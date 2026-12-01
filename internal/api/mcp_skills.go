package api

import (
	"bytes"
	"context"
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"fmt"
	"io/fs"
	"path"
	"strings"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"sigs.k8s.io/yaml"
)

// Agent Skills served over MCP (io.modelcontextprotocol/skills, SEP-2640,
// https://modelcontextprotocol.io/extensions/skills/overview): workflows for
// analyzing benchmarks with this server's tools, distilled from how they
// were used. Every skills/<name>/ directory is one skill; skills/shared/ is
// copied into each so a skill stays self-contained. Files are served via
// resources/read at skill://<name>/<path>, and skills/list / skills/get
// describe each skill with a sha256 manifest computed from the served bytes.

const (
	mcpSkillsExtension = "io.modelcontextprotocol/skills"
	mcpSkillsTTLMs     = 5 * 60 * 1000
	mcpSkillsShared    = "shared"
)

//go:embed skills
var mcpSkillsFS embed.FS

type mcpSkillFile struct {
	URI    string `json:"uri"`
	Digest string `json:"digest"`
	Size   int    `json:"size"`
}

type mcpSkill struct {
	URI         string         `json:"uri"`
	Frontmatter map[string]any `json:"frontmatter"`
	Resources   []mcpSkillFile `json:"resources"`
}

type mcpSkillsListParams struct {
	mcp.ParamsBase
	Cursor string `json:"cursor,omitempty"`
}

type mcpSkillsListResult struct {
	mcp.ResultBase
	mcp.Cacheable
	ResultType string     `json:"resultType"`
	Skills     []mcpSkill `json:"skills"`
}

type mcpSkillsGetParams struct {
	mcp.ParamsBase
	URI string `json:"uri"`
}

type mcpSkillsGetResult struct {
	mcp.ResultBase
	mcp.Cacheable
	ResultType string   `json:"resultType"`
	Skill      mcpSkill `json:"skill"`
}

// loadSkills reads every skill from fsys (skills/<name>/...), merging
// skills/shared/ into each.
func loadSkills(fsys fs.FS) ([]mcpSkill, map[string][]byte, error) {
	dirs, err := fs.ReadDir(fsys, "skills")
	if err != nil {
		return nil, nil, err
	}
	files := map[string][]byte{}
	var skills []mcpSkill
	for _, dir := range dirs {
		name := dir.Name()
		if !dir.IsDir() || name == mcpSkillsShared {
			continue
		}
		skill := mcpSkill{URI: "skill://" + name + "/SKILL.md"}
		for _, root := range []string{"skills/" + name, "skills/" + mcpSkillsShared} {
			err := fs.WalkDir(fsys, root, func(p string, d fs.DirEntry, err error) error {
				if err != nil || d.IsDir() {
					return err
				}
				data, err := fs.ReadFile(fsys, p)
				if err != nil {
					return err
				}
				uri := "skill://" + name + "/" + strings.TrimPrefix(p, root+"/")
				sum := sha256.Sum256(data)
				files[uri] = data
				skill.Resources = append(skill.Resources, mcpSkillFile{URI: uri, Digest: "sha256:" + hex.EncodeToString(sum[:]), Size: len(data)})
				return nil
			})
			if err != nil {
				return nil, nil, err
			}
		}
		body, ok := files[skill.URI]
		if !ok {
			return nil, nil, fmt.Errorf("skill %s has no SKILL.md", name)
		}
		if skill.Frontmatter, err = parseFrontmatter(body); err != nil {
			return nil, nil, fmt.Errorf("skill %s: %w", name, err)
		}
		if skill.Frontmatter["name"] != name || skill.Frontmatter["description"] == nil {
			return nil, nil, fmt.Errorf("skill %s: frontmatter needs name %q and a description", name, name)
		}
		skills = append(skills, skill)
	}
	return skills, files, nil
}

func parseFrontmatter(body []byte) (map[string]any, error) {
	rest, ok := bytes.CutPrefix(body, []byte("---\n"))
	if !ok {
		return nil, fmt.Errorf("SKILL.md must start with YAML frontmatter")
	}
	front, _, ok := bytes.Cut(rest, []byte("\n---\n"))
	if !ok {
		return nil, fmt.Errorf("unterminated frontmatter")
	}
	var out map[string]any
	return out, yaml.Unmarshal(front, &out)
}

// addSkills serves the embedded skills on server.
func addSkills(server *mcp.Server) error {
	skills, files, err := loadSkills(mcpSkillsFS)
	if err != nil {
		return err
	}
	for uri, data := range files {
		server.AddResource(&mcp.Resource{URI: uri, Name: path.Base(uri), MIMEType: "text/markdown"},
			func(context.Context, *mcp.ReadResourceRequest) (*mcp.ReadResourceResult, error) {
				return &mcp.ReadResourceResult{Contents: []*mcp.ResourceContents{{URI: uri, MIMEType: "text/markdown", Text: string(data)}}}, nil
			})
	}
	cache := mcp.Cacheable{TTLMs: mcpSkillsTTLMs, CacheScope: "public"}
	// Few enough to never need a second page, so cursor is ignored.
	if err := mcp.AddReceivingCustomMethod(server, "skills/list",
		func(context.Context, *mcp.ServerSession, *mcpSkillsListParams) (*mcpSkillsListResult, error) {
			return &mcpSkillsListResult{Cacheable: cache, ResultType: "complete", Skills: skills}, nil
		}); err != nil {
		return err
	}
	return mcp.AddReceivingCustomMethod(server, "skills/get",
		func(_ context.Context, _ *mcp.ServerSession, p *mcpSkillsGetParams) (*mcpSkillsGetResult, error) {
			for _, s := range skills {
				if s.URI == p.URI {
					return &mcpSkillsGetResult{Cacheable: cache, ResultType: "complete", Skill: s}, nil
				}
			}
			return nil, mcp.ResourceNotFoundError(p.URI)
		})
}
