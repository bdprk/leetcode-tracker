"""collect.cjs 的 Python 移植：增量页规划与截止判断。"""

TERMINAL = {
    "Accepted", "Wrong Answer", "Time Limit Exceeded", "Memory Limit Exceeded",
    "Output Limit Exceeded", "Runtime Error", "Compile Error", "Internal Error",
}


def _cached(raw, known):
    return known.get(str(raw.get("id") if raw.get("id") is not None else raw.get("submissionId") or ""))


def plan_submission_page(raw_rows, known, history=False):
    """已保存的最终结果无需再次读取题目详情；排队/判题中的结果仍需刷新。"""
    def is_final(raw):
        saved = _cached(raw, known)
        return bool(saved) and saved.get("status") in TERMINAL

    return {
        "rows": list(raw_rows) if history else [r for r in raw_rows if not is_final(r)],
        "reachedKnown": (not history) and any(is_final(r) for r in raw_rows),
    }
