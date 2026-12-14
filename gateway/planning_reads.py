"""Bounded planning reads that do not transfer discarded historical content."""
from . import planning_runtime as runtime
from . import planning_generation as generation


def reminder_rows(client, query_fn, task_ids=None):
    if task_ids is None:
        return runtime._paged_rows(client, "planning_occurrence", query_fn)
    rows = []
    task_ids = sorted(set(task_ids))
    for offset in range(0, len(task_ids), 200):
        batch = task_ids[offset:offset + 200]
        rows.extend(runtime._paged_rows(
            client, "planning_occurrence",
            lambda q: query_fn(q.in_("task_id", batch)),
        ))
    return rows


def attention_timeouts(client):
    # Fetch only classification metadata. A replaced row needs only its ID in
    # the public contract; no notes or frozen display/goal snapshots are needed.
    metadata = runtime._paged_rows(
        client, "planning_occurrence", lambda q: q.eq("status", "timeout"),
        fields="id,task_id,round_key,superseded_at,closed_at,window_end_at",
    )
    metadata = [row for row in metadata if row.get("round_key")]
    superseded = [row["id"] for row in metadata if row.get("superseded_at")]
    current = [row for row in metadata if not row.get("superseded_at")]
    task_rows = runtime._rows_by_ids(
        client, "planning_task", {row["task_id"] for row in current},
        fields="id,refresh_mode",
    )
    tasks = {task["id"]: task for task in task_rows}
    ids = [row["id"] for row in current if row["task_id"] in tasks
           and not generation.is_daily_cycle_death(row, tasks[row["task_id"]])]
    # Recheck status when retrieving the selected content. The caller also
    # rechecks replacement and daily classification against the fresh rows.
    rows = runtime._rows_by_ids(
        client, "planning_occurrence", ids,
        query_fn=lambda q: q.eq("status", "timeout"),
    )
    return rows, superseded
