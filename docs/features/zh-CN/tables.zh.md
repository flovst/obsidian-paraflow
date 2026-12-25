# Markdown 与 HTML 表格

[文档索引](../../README.zh.md) · [English](../EN/tables.en.md)

ParaFlow 为 Markdown 和 HTML 表格提供类似 Typora 的表格样式和悬浮工具栏。你可以编辑单元格、移动行列、调整对齐方式，还可以在 HTML 表格中合并和拆分单元格。

## 使用

<video src="../assets/videos/table/edit-table.mp4" controls=""></video>

https://github.com/user-attachments/assets/44d94da5-6032-467e-87d7-92210ccba373

### 拖动行和列

从左边框拖动行，从上边框拖动列。插入线会标出松手后的放置位置。拖行时可以把指针移到表格左右两侧，拖列时可以移到表格上方或下方。在同一窗口内滚动时，插入线会跟随表格更新。

要一次移动多行或多列，先框选完整的连续行或列，再从选中范围的边缘拖动。只选中部分单元格时，拖动会移动抓取的行或列，并保持合并格完整。按 `Esc` 取消，或在松手后按 `Ctrl+Z` 撤销。

### Markdown 表格

+ 视觉优化：条纹样式、自动布局、宽度自动调整等
+ 快捷键：
  + Alt + 方向键：移动行/列
  + Ctrl + Enter：新增一行
  + Ctrl + Shift + Backspace：删除当前行
+ 表格顶部添加了 Typora 风格的快捷浮窗，提供：
  + 行/列数量调整
  + 水平/垂直对齐调整
  + Markdown 与 HTML 指示与转换
  + 删除与更多菜单

### HTML 表格

<video src="../assets/videos/table/merge-cell.mp4" controls=""></video>

https://github.com/user-attachments/assets/713e93fb-78d1-4bae-aeff-f35cd1f4ddc2

HTML 表格还支持：

+ 垂直对齐
+ 单元格合并 / 拆分（主要参考 excel 中的行为）
+ 对 Markdown 表格应用垂直对齐等需要 HTML 表达的格式时，ParaFlow 会将支持的表格转换为标准 HTML
+ 提供 HTML 表格源码格式化

## 设置

在 **设置 → ParaFlow → 编辑 → 表格** 中调整：

| 设置 | 用途 |
| --- | --- |
| 显示增强 | 自动布局、条纹与溢出处理 |
| 编辑增强 | 单元格操作、合并、格式与 HTML 转换 |
| 表格内自动换行 | 在折行显示与宽表格横向滚动之间切换 |
| 单元格合并提示 | 恢复合并时丢弃其它单元格内容的提示 |

显示增强和编辑增强可以分别启用。表格颜色、边框和字体由[内容主题](themes.zh.md)提供。

## 示例

[Markdown 与 HTML 表格展示](../../../dist/showcase/features/Markdown%20and%20HTML%20tables.zh.md) 包含水平和垂直对齐、长文本、跨行跨列及 HTML 单元格格式。
