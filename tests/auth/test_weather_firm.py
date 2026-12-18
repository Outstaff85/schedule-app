"""weather._firm_point without the emulator (perf review auth-core-7): a manager's weather reads only the firm's
clients' lat, lng and sortIndex (a projection), and picks the first by sortIndex with a map point. test_weather.py
checks the function end to end on the emulator."""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "functions-auth"))

import weather  # noqa: E402


class Snap:
    def __init__(self, d):
        self._d = d

    def to_dict(self):
        return dict(self._d)


class Q:
    def __init__(self, rows, asked):
        self.rows, self.asked = rows, asked

    def select(self, fields):
        self.asked.append(tuple(fields))
        return Q([{k: v for k, v in r.items() if k in fields} for r in self.rows], self.asked)

    def stream(self):
        if not self.asked:
            raise AssertionError("streamed without a projection")
        return [Snap(r) for r in self.rows]


class DB:
    def __init__(self, rows):
        self.rows, self.asked = rows, []

    def collection(self, name):
        return self

    def document(self, name):
        return self

    def select(self, fields):
        return Q(self.rows, self.asked).select(fields)

    def stream(self):
        return Q(self.rows, self.asked).stream()


def test_the_firm_s_main_site_is_read_from_a_projection():
    db = DB([{"name": "B", "lat": 32.1, "lng": 34.8, "sortIndex": 2, "billing": {"rate": 99}},
             {"name": "A", "lat": 0, "lng": 0, "sortIndex": 0},               # no map point
             {"name": "C", "lat": 31.7, "lng": 35.2, "sortIndex": 1}])
    assert weather._firm_point(db, "t1") == (31.7, 35.2)
    assert db.asked == [("lat", "lng", "sortIndex")]
    assert weather._firm_point(db, None) is None
