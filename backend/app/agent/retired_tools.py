"""已从对话运行时退役的题库工具：只保留历史记录的失败关闭识别。

题库出题、组卷、导出等业务工具连同参数定义和执行能力都已移除；保留这份名称
清单，是为了让恢复、投影和只读读取在遇到旧记录时识别出正文来源，避免已退役
工具的观察重新进入模型上下文或经读取接口返回。这里不保留任何工具定义、模型
参数或执行能力，也不依赖旧工作台的登录桥接模块。
"""
import json

HISTORY_TOOL_NAMES = frozenset({
    "save_questions", "search_questions", "read_question", "update_question",
    "create_paper", "read_paper", "update_paper", "export_paper", "get_export",
})

RETIRED_TOOL_NOTICE = "题目工作台工具已停用，历史结果正文不再提供"


def retired_message(message):
    """把已退役工具的历史观察替换为不含正文的失败关闭回执。

    回执保留 role、name 和 tool_call_id 等协议字段，使模型侧的调用与结果继续
    配对；只替换内容，不回写或丢弃数据库中的原始记录。

    Args:
        message: 已保存的工具消息。

    Returns:
        新的工具消息字典，content 为提示正文不可用的 JSON。
    """
    note = {"error": RETIRED_TOOL_NOTICE, "retired": True}
    return {**message, "content": json.dumps(note, ensure_ascii=False)}
