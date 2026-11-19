import threading
import time
from concurrent.futures import ThreadPoolExecutor

from .errors import ConnectorError, cancelled, timeout

CANCEL_POOL = ThreadPoolExecutor(max_workers=4, thread_name_prefix="dsh-cancel")


class Operation:
    def __init__(self, operation_id, timeout_seconds=60):
        self.id = operation_id
        self.deadline = time.monotonic() + timeout_seconds
        self.cancel_event = threading.Event()
        self.timed_out = False
        self.lock = threading.Lock()
        self.cancel_callback = None
        self.finished = False

    def bind_cancel(self, callback):
        with self.lock:
            self.cancel_callback = callback
            pending = self.cancel_event.is_set() and callback is not None
        if pending:
            CANCEL_POOL.submit(self._cancel_driver, callback)

    @staticmethod
    def _cancel_driver(callback):
        try:
            callback()
        except Exception:
            # The execution thread must observe that the query stopped before
            # returning CANCELLED; the request endpoint only acknowledges intent.
            pass

    def request_cancel(self, timed_out=False):
        with self.lock:
            self.timed_out = self.timed_out or timed_out
            already = self.cancel_event.is_set()
            self.cancel_event.set()
            callback = self.cancel_callback
        if callback and not already:
            CANCEL_POOL.submit(self._cancel_driver, callback)

    def check_deadline(self):
        if time.monotonic() >= self.deadline:
            self.request_cancel(timed_out=True)

    def guard(self):
        self.check_deadline()
        if self.cancel_event.is_set():
            raise timeout() if self.timed_out else cancelled()

    def finish(self):
        with self.lock:
            self.finished = True
            self.cancel_callback = None


class Registry:
    def __init__(self, capacity=8):
        self.lock = threading.Lock()
        self.active = {}
        self.cancelled_ids = {}
        self.capacity = capacity

    def begin(self, operation_id, timeout_seconds):
        with self.lock:
            now = time.monotonic()
            self.cancelled_ids = {key: expiry for key, expiry in self.cancelled_ids.items() if expiry > now}
            if operation_id in self.active:
                raise ConnectorError("OPERATION_EXISTS", "此操作正在执行，请勿重复提交。", 409)
            if len(self.active) >= self.capacity:
                raise ConnectorError("CONNECTOR_BUSY", "连接服务繁忙，请稍后重试。", 429)
            state = Operation(operation_id, timeout_seconds)
            if operation_id in self.cancelled_ids:
                state.request_cancel()
            self.active[operation_id] = state
            return state

    def cancel(self, operation_id):
        with self.lock:
            state = self.active.get(operation_id)
            # A cancellation can arrive before /execute reaches its worker.
            # Bounded tombstones stop late work without persisting credentials.
            if not state:
                if len(self.cancelled_ids) >= 2048:
                    self.cancelled_ids.pop(next(iter(self.cancelled_ids)))
                self.cancelled_ids[operation_id] = time.monotonic() + 180
        if state:
            state.request_cancel()

    def finish(self, state):
        state.finish()
        with self.lock:
            self.active.pop(state.id, None)

    def cancel_all(self):
        with self.lock:
            states = list(self.active.values())
        for state in states:
            state.request_cancel()
