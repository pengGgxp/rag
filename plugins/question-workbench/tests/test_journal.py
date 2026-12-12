"""题库提交的唯一性、完整性与回读确认。"""

import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from app import journal


class JournalTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "commits"

    def test_add_and_read_preserves_prior_bytes(self):
        self.assertEqual(journal.read(self.path), (None, None))
        first = journal.append(self.path, None, {"题目": []})
        original = (self.path / f"{first}.json").read_bytes()
        state = {"题目": ["已保存"]}
        second = journal.append(self.path, first, state)
        self.assertNotEqual(first, second)
        self.assertEqual(journal.read(self.path), (second, state))
        self.assertEqual((self.path / f"{first}.json").read_bytes(), original)
        with self.assertRaises(journal.JournalError):
            journal.append(self.path, first, {"题目": ["过期写入"]})
        self.assertEqual(len(list(self.path.iterdir())), 2)

    def test_fork_visible_on_readback_does_not_report_success(self):
        first = journal.append(self.path, None, {"n": 1})
        journal.append(self.path, first, {"n": 2})
        real_read = journal.read
        # 模拟预检刚读到旧链头，但提交回读已能看到另一条分支。
        with patch.object(journal, "read", side_effect=[(first, {"n": 1}),
                journal.JournalError("fork")]):
            with self.assertRaises(journal.JournalError):
                journal.append(self.path, first, {"n": 3})
        with self.assertRaisesRegex(journal.JournalError, "分叉"):
            real_read(self.path)
        self.assertEqual(len(list(self.path.iterdir())), 3)

    def test_partial_file_and_checksum_mismatch_fail_closed(self):
        first = journal.append(self.path, None, {"n": 1})
        second = journal.append(self.path, first, {"n": 2})
        path = self.path / f"{second}.json"
        complete = path.read_bytes()
        for corrupt in (complete[:-1], complete.replace(b'"n":2', b'"n":3')):
            path.write_bytes(corrupt)
            with self.assertRaises(journal.JournalError):
                journal.read(self.path)
            with self.assertRaises(journal.JournalError):
                journal.append(self.path, first, {})

    def test_missing_parent_fails_closed(self):
        first = journal.append(self.path, None, {"n": 1})
        journal.append(self.path, first, {"n": 2})
        (self.path / f"{first}.json").unlink()
        with self.assertRaisesRegex(journal.JournalError, "父链"):
            journal.read(self.path)

    def test_write_error_is_not_success_and_keeps_diagnostic_file(self):
        with patch.object(journal.os, "fsync", side_effect=OSError("挂载写入失败")):
            with self.assertRaisesRegex(journal.JournalError, "未能确认"):
                journal.append(self.path, None, {"n": 1})
        self.assertEqual(len(list(self.path.iterdir())), 1)

    def test_identifier_collision_does_not_overwrite(self):
        first = journal.append(self.path, None, {"n": 1})
        with patch.object(journal.uuid, "uuid4") as new_id:
            new_id.return_value.hex = first
            with self.assertRaises(journal.JournalError):
                journal.append(self.path, first, {"n": 2})
        self.assertEqual(journal.read(self.path), (first, {"n": 1}))
