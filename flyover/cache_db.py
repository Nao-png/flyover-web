"""SQLite WAL + インメモリ LRU による単一ファイルタイルキャッシュ。

Windows NTFS などで数万個の細切れファイル（os.path.exists / tmp + os.replace）を作る代わりに、
単一 SQLite WAL ファイル + インメモリ LRU でロック競合とファイルシステム syscall を大幅に削減する。
"""
import collections
import os
import sqlite3
import threading


class TileCache:
    def __init__(self, db_path, mem_mb=128):
        os.makedirs(os.path.dirname(os.path.abspath(db_path)), exist_ok=True)
        self.db_path = db_path
        self.mem_limit = mem_mb * 1024 * 1024
        self._mem = collections.OrderedDict()
        self._mem_bytes = 0
        self._mem_lock = threading.Lock()
        self._write_lock = threading.Lock()
        self._local = threading.local()

        conn = self._conn()
        conn.execute("PRAGMA journal_mode=WAL;")
        conn.execute("PRAGMA synchronous=NORMAL;")
        conn.execute("PRAGMA temp_store=MEMORY;")
        conn.execute("PRAGMA mmap_size=268435456;")  # 256 MB mmap
        conn.execute(
            "CREATE TABLE IF NOT EXISTS tiles ("
            "k TEXT PRIMARY KEY, "
            "v BLOB NOT NULL"
            ") WITHOUT ROWID;"
        )
        conn.commit()

    def _conn(self):
        conn = getattr(self._local, "conn", None)
        if conn is None:
            conn = sqlite3.connect(self.db_path, timeout=30.0, check_same_thread=False)
            conn.execute("PRAGMA synchronous=NORMAL;")
            conn.execute("PRAGMA mmap_size=268435456;")
            self._local.conn = conn
        return conn

    def get(self, key):
        with self._mem_lock:
            val = self._mem.get(key)
            if val is not None:
                self._mem.move_to_end(key)
                return val
        row = self._conn().execute("SELECT v FROM tiles WHERE k = ?", (key,)).fetchone()
        if row is None:
            return None
        val = bytes(row[0])
        self._put_mem(key, val)
        return val

    def put(self, key, data):
        blob = data if data is not None else b""
        self._put_mem(key, blob)
        with self._write_lock:
            conn = self._conn()
            conn.execute("INSERT OR REPLACE INTO tiles (k, v) VALUES (?, ?)", (key, blob))
            conn.commit()

    def _put_mem(self, key, val):
        sz = len(val)
        if sz > self.mem_limit // 4:
            return
        with self._mem_lock:
            old = self._mem.pop(key, None)
            if old is not None:
                self._mem_bytes -= len(old)
            self._mem[key] = val
            self._mem_bytes += sz
            while self._mem_bytes > self.mem_limit and self._mem:
                _, evicted = self._mem.popitem(last=False)
                self._mem_bytes -= len(evicted)

    def close(self):
        conn = getattr(self._local, "conn", None)
        if conn is not None:
            conn.close()
            self._local.conn = None
