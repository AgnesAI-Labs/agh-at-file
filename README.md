# agh-at-file

工作区 `@` 路径引用插件：在 AGH 里检索工作区路径，并把 `@path` 校验为只含路径与类型的引用标记。**引用从不携带文件内容**。

本插件由上游 0.7.0 版本的 @ 路径引用插件移植而来。上游是 Web 输入框里的路径选择器（宿主侧工作区索引 + 前置步骤的 `@path` 标记 + 浏览器侧输入触发与设置界面）；AGH 社区插件没有宿主输入框与浏览器 bundle 面，因此这里把同一套宿主行为表达成两个只读工具，并附一份沿用上游约定的技能。

## 工具

| 工具 | 作用 |
| --- | --- |
| `at_file_search` | 按文件名、前缀或有序路径片段检索工作区条目，返回相对路径、类型与文件字节数 |
| `at_file_scan_mentions` | 把文本里的 `@path` 校验为工作区内存在的路径，产出 `<workspace-reference path="…" kind="file\|directory" />` |

两个工具都只返回路径与类型，不打开被引用的文件，也不列出被引用目录的子项。需要内容时由代理用会话内已有工具按需读取。

检索规则沿用上游：

- 空查询浅层优先、同层目录优先；
- 精确名、前缀、紧凑匹配排在松散匹配之前；
- 含 `/` 的查询按顺序匹配路径片段（`src/view` → `src/client/view.ts`），尾部斜杠在该路径内检索；
- 默认跳过版本控制目录、IDE 元数据、依赖树、缓存与构建输出，以及 `.DS_Store`、`Thumbs.db`、`desktop.ini`；
- `maxIndexedFiles` 是硬上限，命中上限时如实报告结果可能不完整；
- 绝对路径与逃逸工作区的路径一律忽略。

## 技能

`skills/at-file-references/SKILL.md`：`@` 标记的语法、校验与读取约定。

## 安装

```sh
agh plugin install <this-package>.tgz
```

安装后在插件的工具列表里即可看到 `at_file_search` 与 `at_file_scan_mentions`，技能列表里出现 `at-file-references`。

## 许可证

MIT，见 `LICENSE`。
