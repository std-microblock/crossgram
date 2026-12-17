commit message 用 `scope: detail` 的格式，要有详细的单元测试和 e2e 测试。

这个项目非常早期不需要考虑数据库/API Break，想改什么就改什么。

若存在上级工作区 `../AGENTS.md`，以其工作流与目录约定为准（优先级高于本文件）：

- 默认直接在当前仓库内修改与测试，无需为常规改动另建 worktree，除非显式要求。
- 需要创建独立 worktree、存放临时脚本或克隆参考客户端源码（如 AyuGramDesktop、Nagram）时，按上级目录的 `work/` 约定分类放置（不要放在仓库内或 `.worktrees/`）。
- QQNT 的协议实现端通常位于上级同级目录 `../qqnt-bridge`。
