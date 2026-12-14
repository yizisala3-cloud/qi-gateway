"""In-process revocation witnesses shared by all connections to a QQ ledger.

Database work captures witnesses before reading eligibility. Writers mark the
affected entity until COMMIT/ROLLBACK completes; the socket fence only reads
immutable memory tokens. Weak entries live as long as a reader or writer needs
them, without retaining every historical reminder ID.
"""
from __future__ import annotations

import os
import threading
from weakref import WeakValueDictionary


def database_identity(path):
    return object() if str(path) == ':memory:' else os.path.normcase(os.path.realpath(path))


class Revision:
    def __init__(self):
        self.token = (0, 0)  # revision, active writers
        self.lock = threading.Lock()

    def change(self, writers):
        with self.lock:
            version, active = self.token
            self.token = (version+1, active+writers)


_revisions = WeakValueDictionary()
_registry_lock = threading.Lock()


def submission_revision(database, key):
    with _registry_lock:
        identity = (database, key)
        revision = _revisions.get(identity)
        if revision is None:
            revision = Revision()
            _revisions[identity] = revision
        return revision


class SubmissionChanges:
    """Keep affected witnesses dirty through the enclosing SQLite transaction."""
    def __init__(self, database):
        self.database = database
        self.revisions = {}

    def __enter__(self):
        return self

    def touch(self, key):
        if key not in self.revisions:
            revision = submission_revision(self.database, key)
            revision.change(1)
            self.revisions[key] = revision

    def __exit__(self, *exc):
        for revision in self.revisions.values():
            revision.change(-1)
        self.revisions.clear()
