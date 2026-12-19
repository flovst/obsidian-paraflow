# Math

[Documentation](../../README.md) · [中文](../zh-CN/math.zh.md)

ParaFlow provides inline math previews and Typora-like editing for math blocks.

## Use

<video src="../assets/videos/math/edit-math.mp4" controls=""></video>

https://github.com/user-attachments/assets/1c39197c-d40d-4bac-ad59-6111b55baa35

The main changes are syntax colors, previews, and editing improvements. The default red-and-green palette was a little too much for me.

- **Inline math:** displays a formula preview.
- **Block math:** hides the `$$` boundaries to reduce accidental edits. Edit the boundaries in Source mode.

## Settings

Open **Settings → ParaFlow → Editing → Math**. Math enhancements are on by default. They apply to formulas rendered by ParaFlow and leave the Markdown source unchanged.

| Setting | Default | What it does |
| --- | --- | --- |
| Syntax colors | One Light | Also offers Solarized, Light+, Follow Obsidian, and Typora. |
| Extended math commands | On | Adds 97 shortcuts, including `\empty` for the empty set, `\R` for the real numbers, and `\bold{v}` for a bold v. |
| Inherit macros within a note | On | Definitions such as `\newcommand` and `\renewcommand` apply to later formulas in source order. Turn this off to limit each definition to its own formula. |
| Automatic equation numbering | Off | **AMS rules** numbers equations in environments such as `equation` and `align`. **All display equations** also numbers ordinary math blocks. Inline math stays unnumbered. |
| Equation references | Off | Use `\ref` or `\eqref` in math to reference a number marked with `\label` in the same note, even if the label appears later. |

Each note has its own definitions, numbers, and labels. With references on, ParaFlow analyzes the formulas in the whole note first. Long notes may take longer to show their first equation. SVG rendering stays on demand.

### Custom math macros

On desktop, click the folder icon next to **Custom math macros** to reveal `preamble.sty`. ParaFlow creates the file if needed. The default location is `.obsidian/plugins/paraflow/preamble.sty` in the current vault.

Save MathJax definitions as UTF-8 without `$` or `$$` delimiters. For example, save the following line and click the reload icon to use `$\vect{x}$` across notes in this vault.

```tex
\newcommand{\vect}[1]{\mathbf{#1}}
```

ParaFlow reads the file at startup. Reload it manually after external edits. Import validates the `.sty` file and backs up the existing file in the same folder before replacing it. If validation fails, the active definitions stay in effect. Export includes only your custom file. Built-in shortcuts are stored separately. The file supports MathJax syntax and cannot load arbitrary LaTeX packages.

## Examples

Turn on **Equation references** and set **Automatic equation numbering** to **All display equations** to try this forward reference. The math block uses the macro defined on the first line.

```md
Let $\newcommand{\vct}[1]{\mathbf{#1}}\vct{x}\in\R^n$. See $\eqref{norm}$ for its norm.

$$
\|\vct{x}\|^2 = \sum_{i=1}^n x_i^2 \label{norm}
$$
```

`\label` alone does not assign a number. With automatic numbering off, add `\tag{A}` before `\label{norm}`. Then `\eqref{norm}` displays (A) and `\ref{norm}` displays A. In `align`, use `\notag` or `\nonumber` to skip a row.

The [Math and code blocks showcase](../../../dist/showcase/features/Math%20and%20code%20blocks.en.md) includes inline formulas, fractions, sums, multiline alignment, and matrices.
