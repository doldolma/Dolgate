package main

import (
	"bytes"
	_ "embed"
	"encoding/json"
	"errors"
	"slices"
)

// tools.json is the only source of the tool list and the instructions the
// bridge gives agents.
//
//go:embed tools.json
var catalogJSON []byte

type catalog struct {
	instructions string
	tools        json.RawMessage // compact JSON array, sent as is by tools/list
	names        []string
}

func loadCatalog() (*catalog, error) {
	var file struct {
		Instructions string          `json:"instructions"`
		Tools        json.RawMessage `json:"tools"`
	}
	if err := json.Unmarshal(catalogJSON, &file); err != nil {
		return nil, err
	}
	var tools []struct {
		Name string `json:"name"`
	}
	if err := json.Unmarshal(file.Tools, &tools); err != nil {
		return nil, err
	}
	var compact bytes.Buffer
	if err := json.Compact(&compact, file.Tools); err != nil {
		return nil, err
	}
	c := &catalog{instructions: file.Instructions, tools: compact.Bytes()}
	for _, tool := range tools {
		if tool.Name == "" {
			return nil, errors.New("tool without a name")
		}
		c.names = append(c.names, tool.Name)
	}
	return c, nil
}

func (c *catalog) has(name string) bool {
	return slices.Contains(c.names, name)
}
