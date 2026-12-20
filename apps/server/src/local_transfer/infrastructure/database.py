from pathlib import Path

from psycopg.rows import dict_row
from psycopg_pool import ConnectionPool


def open_pool(dsn):
    pool = ConnectionPool(dsn, kwargs={"row_factory": dict_row}, open=False, min_size=1, max_size=6)
    try:
        pool.open(wait=True, timeout=10)
        with pool.connection() as db:
            db.execute("SELECT pg_advisory_xact_lock(7154201)")
            db.execute("CREATE TABLE IF NOT EXISTS migrations (name text PRIMARY KEY)")
            applied = {row["name"] for row in db.execute("SELECT name FROM migrations")}
            for migration in sorted((Path(__file__).resolve().parents[3] / "migrations").glob("*.sql")):
                if migration.name not in applied:
                    db.execute(migration.read_text(encoding="utf-8"))
                    db.execute("INSERT INTO migrations VALUES (%s)", (migration.name,))
        return pool
    except Exception:
        pool.close()
        raise


def record_change(db, message_id):
    # Serialize sequence assignment through commit so a cursor cannot skip a delayed writer.
    db.execute("SELECT pg_advisory_xact_lock(7154202)")
    db.execute("INSERT INTO changes (message_id) VALUES (%s)", (message_id,))
    db.execute("NOTIFY local_transfer_changes")
