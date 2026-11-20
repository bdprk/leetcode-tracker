"""Windows DPAPI 封装：等价 Electron safeStorage，用于加密云端密钥与 Cookie 快照。"""
import base64
import ctypes
import ctypes.wintypes


class _DATA_BLOB(ctypes.Structure):
    _fields_ = [("cbData", ctypes.wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_char))]


def _blob(data):
    buf = ctypes.create_string_buffer(data, len(data))
    blob = _DATA_BLOB()
    blob.cbData = len(data)
    blob.pbData = ctypes.cast(buf, ctypes.POINTER(ctypes.c_char))
    return blob, buf


def _free(blob_ptr):
    ctypes.windll.kernel32.LocalFree(ctypes.cast(blob_ptr, ctypes.c_void_p))


def protect(text):
    """明文 -> DPAPI 加密的 base64 字符串（当前用户可解）。"""
    if not text:
        return ""
    data = text.encode("utf-8")
    in_blob, in_buf = _blob(data)
    out_blob = _DATA_BLOB()
    if not ctypes.windll.crypt32.CryptProtectData(
            ctypes.byref(in_blob), None, None, None, None, 0, ctypes.byref(out_blob)):
        raise OSError("DPAPI 加密失败")
    try:
        encrypted = ctypes.string_at(out_blob.pbData, out_blob.cbData)
        return base64.b64encode(encrypted).decode("ascii")
    finally:
        _free(out_blob.pbData)


def unprotect(b64_text):
    """DPAPI base64 -> 明文；失败返回 None（兼容旧数据无法解密的场景）。"""
    if not b64_text:
        return ""
    try:
        encrypted = base64.b64decode(b64_text)
    except Exception:
        return None
    in_blob, in_buf = _blob(encrypted)
    out_blob = _DATA_BLOB()
    if not ctypes.windll.crypt32.CryptUnprotectData(
            ctypes.byref(in_blob), None, None, None, None, 0, ctypes.byref(out_blob)):
        return None
    try:
        return ctypes.string_at(out_blob.pbData, out_blob.cbData).decode("utf-8", "replace")
    finally:
        _free(out_blob.pbData)
