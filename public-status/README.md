# public-status

`incidents.json` is the list the status page (`GET /status`, `/status.json`) shows under "Incidents".
It is read on every request, so editing it needs no restart — commit a change and `git pull` on the
server.

Each entry:

```json
{
  "date": "2026-12-02",
  "title": "Short title",
  "status": "resolved",            // free text: resolved | monitoring | investigating
  "summary": "One or two sentences (optional).",
  "url": "https://...  (optional)"
}
```

Newest is shown first (sorted by `date`). Keep it short and factual. A malformed file is treated as
no incidents, so the page never breaks.
