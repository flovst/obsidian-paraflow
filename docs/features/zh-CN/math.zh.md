# 公式

[文档索引](../../README.zh.md) · [English](../EN/math.en.md)

ParaFlow 提供行内公式预览与类似 Typora 中的公式块编辑。

## 使用

<video src="../assets/videos/math/edit-math.mp4" controls=""></video>

https://github.com/user-attachments/assets/1c39197c-d40d-4bac-ad59-6111b55baa35

主要是修改配色方案（原版超绝红配绿，这谁绷得住），提供预览与优化编辑：

+ 行内公式：显示公式预览。
+ 公式块：隐藏 `$$` 边界，减少误编辑；可在源码视图中修改边界。

## 设置

在 **设置 → ParaFlow → 编辑 → 公式** 中调整以下选项。公式增强默认开启，只影响 ParaFlow 渲染的公式，保留笔记中的 Markdown 源码。

| 选项 | 默认值 | 用途 |
| --- | --- | --- |
| 语法高亮 | One Light | 还可选 Solarized、Light+、跟随 Obsidian 或 Typora。 |
| 扩展数学命令 | 开启 | 内置 97 个简写，例如 `\empty` 表示空集，`\R` 表示实数集，`\bold{v}` 加粗 v。 |
| 文档内宏继承 | 开启 | 公式里的 `\newcommand` 和 `\renewcommand` 按源码顺序影响同一篇笔记的后续公式。关闭后，定义仅在当前公式中生效。 |
| 公式自动编号 | 关闭 | **AMS 规则** 给 `equation`、`align` 等环境编号。**所有独立公式** 也给普通公式块编号。行内公式不自动编号。 |
| 公式交叉引用 | 关闭 | 在公式中用 `\ref` 或 `\eqref` 引用同一篇笔记里用 `\label` 标记的编号，支持前向引用。 |

宏、编号和标签按笔记隔离。开启交叉引用后，ParaFlow 需要先分析整篇笔记的公式，长文档首次显示可能稍慢。SVG 仍按需渲染。

### 自定义数学宏

在 **自定义数学宏** 一行，桌面端点击文件夹图标可打开 `preamble.sty` 所在目录。文件默认位于当前仓库的 `.obsidian/plugins/paraflow/preamble.sty`，首次打开目录时会自动创建缺失的文件。

用 UTF-8 保存 MathJax 支持的定义，省略 `$` 和 `$$`。例如写入以下一行，保存后点击刷新图标，即可在本仓库的笔记中使用 `$\vect{x}$`。

```tex
\newcommand{\vect}[1]{\mathbf{#1}}
```

ParaFlow 启动时读取该文件，外部编辑后需手动刷新。导入会先校验 `.sty` 文件，替换已有内容前会在同一目录备份。校验失败时保留已生效的定义。导出只包含自定义文件，内置简写单独维护。这里支持 MathJax 语法，不能直接加载任意 LaTeX 宏包。

## 示例

开启 **公式交叉引用**，将 **公式自动编号** 设为 **所有独立公式**，试试下面的前向引用。首行定义的宏在后面的公式块中仍可用。

```md
令 $\newcommand{\vct}[1]{\mathbf{#1}}\vct{x}\in\R^n$。范数见式 $\eqref{norm}$。

$$
\|\vct{x}\|^2 = \sum_{i=1}^n x_i^2 \label{norm}
$$
```

`\label` 只标记公式。关闭自动编号时，可以在 `\label{norm}` 前加 `\tag{A}`，此时 `\eqref{norm}` 显示为 (A)，`\ref{norm}` 显示为 A。在 `align` 中可用 `\notag` 或 `\nonumber` 跳过某一行的编号。

[公式与代码块展示](../../../dist/showcase/features/Math%20and%20code%20blocks.zh.md) 包含行内公式、分式、求和、多行对齐和矩阵示例。
