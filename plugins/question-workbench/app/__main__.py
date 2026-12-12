"""支持 ``python3 -m app`` 形式的命令行入口。"""

from app.cli import main

if __name__ == "__main__":
    raise SystemExit(main())
