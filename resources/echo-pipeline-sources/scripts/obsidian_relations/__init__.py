"""obsidian_relations — Wave 2 关系层模块。

子模块：
  related         — related 字段规范与生成
  index_update    — 索引页更新策略（默认 dry-run，确认后受控追加）
  published_chain — published 引用链规则
  weave           — 往回织 L1 / L2 / L3 分层建议与受控写入
  feishu_handoff  — 飞书 handoff 对象生成（不调用飞书 API）

所有 dry-run 函数只返回将要做什么；受控写入函数必须显式确认，不发飞书 HTTP 请求。
"""

__version__ = "2.0.0"
