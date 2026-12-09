"""题库工作台插件。

源码、CLI、Web 与 SKILL.md 位于同一目录，数据默认保存在 ``data/``。
仅依赖 Python 标准库（3.10+），可直接在知库云电脑中运行。
"""

from app.core import PLUGIN_VERSION, QWError, QuestionWorkbench

__all__ = ["PLUGIN_VERSION", "QWError", "QuestionWorkbench"]
__version__ = PLUGIN_VERSION
