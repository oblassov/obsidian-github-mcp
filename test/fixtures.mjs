// A small made-up vault that mirrors real Obsidian habits: frontmatter, inline tags, wiki links,
// a Kanban board with a Complete lane, an Archive and a settings block, and daily notes.
export const BOARD = `---
created: 2025-03-07T09:30

kanban-plugin: board

---

## Reading list

- [ ] Dune [notes](https://example.com/dune)
- [x] Solaris
- [ ] Neuromancer


## Backlog 📋

- [ ] **Plan the garden**
\t- buy seeds
\t- draw a map
- [ ] Read [[Deep Work]]


## In Progress ⌛



## Done ✅

**Complete**


***

## Archive

- [x] Old card

%% kanban:settings
\`\`\`
{"kanban-plugin":"board","list-collapse":[false,false,false,false],"show-checkboxes":true}
\`\`\`
%%`;

export const FILES = {
  ".obsidian/daily-notes.json": JSON.stringify({ folder: "Journal", format: "dddd, MMMM Do, YYYY" }),
  ".obsidian/community-plugins.json": JSON.stringify(["obsidian-git", "obsidian-kanban", "dataview"]),
  ".obsidian/workspace.json": "{}",
  "Boards/Projects.md": BOARD,
  "Deep Work.md": `---
tags:
  - books
  - productivity
author: Cal Newport
---
# Deep Work

Rules for focused success. See [[Focus]] and [[Boards/Projects|my board]].

\`\`\`
#not-a-tag [[Not a link]]
\`\`\`

## Notes
- Schedule every minute #productivity/time
`,
  "Focus.md": `Focus is a skill. Related: [[Deep Work#Notes]], ![[diagram.png]], [[Missing note]].

#musings #brain
`,
  "Ideas/App ideas.md": `---
status: draft
---
- Kanban for the fridge #ideas
- A link to [deep work](../Deep%20Work.md)
`,
  "Ideas/Focus.md": "Another note named Focus, in a folder. #ideas\n",
  "Journal/Friday, March 7th, 2025.md": "## Log\n- woke up\n\n## Tasks\n- [ ] water plants\n",
  "Attachments/diagram.png": "PNGDATA",
  ".trash/old.md": "deleted note",
  "A very long folder name that keeps going and going/and a long subfolder too/A note with a long name.md": "long path #long\n",
};
