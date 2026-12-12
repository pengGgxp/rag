"""当前聊天可按需读取的内置制作指南，不加载旧站点 Skill 目录。"""
from pathlib import Path

SKILLS = {
    "builtin:skill-authoring": ("制作 Skill", "把用户的流程、经验或规则写成可复用的 SKILL.md 与参考资料。", "skill-authoring.md"),
    "builtin:plugin-authoring": ("制作插件", "用一个或多个 Skill 和可选 MCP 模板制作可预览、安装的插件目录。", "plugin-authoring.md"),
}
VERSION = 1
TOOL = {"type": "function", "function": {"name": "load_skill",
    "description": "读取匹配任务的内置制作 Skill 全文。只接受系统目录中的内置 ID；加载不写文件、不授权。",
    "parameters": {"type": "object", "properties": {"skill_id": {"type": "string", "enum": list(SKILLS)}},
                   "required": ["skill_id"], "additionalProperties": False}}}


def catalog():
    return [{"id": key, "name": name, "description": description} for key, (name, description, _) in SKILLS.items()]


def load(arguments, *, can_write):
    key = arguments.get("skill_id")
    if set(arguments) != {"skill_id"} or not isinstance(key, str) or key not in SKILLS:
        return {"error": "请选择系统列出的内置制作 Skill", "error_code": "skill_not_found"}
    name, description, filename = SKILLS[key]
    instructions = (Path(__file__).with_name("authoring_guides") / filename).read_text(encoding="utf-8")
    return {"id": key, "name": name, "description": description, "version": VERSION,
            "workspace_write_available": can_write, "instructions": instructions}
