"""GUI 使用 Qt；独立 worker 同步执行原 runner 并转发进度。"""
import sys

if not getattr(sys, '_tuyan_headless', False):
    from PyQt6.QtCore import QThread, pyqtSignal
else:
    class _BoundSignal:
        def __init__(self):
            self.callbacks = []

        def connect(self, callback):
            self.callbacks.append(callback)

        def emit(self, *args):
            for callback in self.callbacks:
                callback(*args)

    class pyqtSignal:
        def __init__(self, *types):
            pass

        def __set_name__(self, owner, name):
            self.name = '_signal_' + name

        def __get__(self, instance, owner):
            if instance is None:
                return self
            if self.name not in instance.__dict__:
                instance.__dict__[self.name] = _BoundSignal()
            return instance.__dict__[self.name]

    class QThread:
        def __init__(self, parent=None):
            pass
