import sys
import unittest
from pathlib import Path

SCRIPTS_DIR = Path(__file__).resolve().parents[1] / "plugin" / "skills" / "quasar" / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import publish_review_session as prs


class TestIncrementalResolvedFindings(unittest.TestCase):
    def test_resolved_staged_finding_is_unstaged_and_flagged_resolved_in_delta(self) -> None:
        prior_staged = {
            "id": "finding-1",
            "kind": "ai_candidate",
            "status": "staged",
            "stagedForGithub": True,
            "path": "lib/foo.dart",
            "startLine": 42,
            "endLine": 45,
            "title": "Missing null guard",
            "whyItMatters": "Can throw NPE.",
        }
        prior_reemitted = {
            "id": "finding-2",
            "kind": "user_staged",
            "status": "staged",
            "stagedForGithub": True,
            "path": "lib/bar.dart",
            "startLine": 10,
            "endLine": 10,
            "title": "Handle empty list",
            "whyItMatters": "Crashes on empty input.",
        }
        prior_untouched_resolved = {
            "id": "finding-3",
            "kind": "ai_candidate",
            "status": "staged",
            "stagedForGithub": True,
            "path": "lib/baz.dart",
            "startLine": 20,
            "endLine": 22,
            "title": "Caller passes stale flag",
            "whyItMatters": "Stale state.",
        }
        prior_candidate = {
            "id": "finding-4",
            "kind": "ai_candidate",
            "status": "candidate",
            "stagedForGithub": False,
            "path": "lib/foo.dart",
            "startLine": 80,
            "endLine": 82,
            "title": "Minor nit",
            "whyItMatters": "Style.",
        }

        inc_base = {
            "previousHeadSha": "1111111aaaaaaa",
            "newHeadSha": "2222222bbbbbbb",
            "deltaFiles": ["lib/foo.dart", "lib/bar.dart"],
            "unchangedFiles": ["lib/baz.dart"],
            "carriedUntouchedThreads": [prior_untouched_resolved],
            "priorTouchedThreads": [prior_staged, prior_reemitted, prior_candidate],
            "carriedChapters": [],
        }

        # Simulate LLM marking all 4 resolved (even re-emitting finding-2 in findings)
        merged = {
            "pr": {"headSha": "2222222bbbbbbb"},
            "cliffsNotes": {},
            "chapters": [],
            "threads": [dict(prior_reemitted)],
        }
        payload = {
            "priorFindingUpdates": [
                {"id": "finding-1", "action": "resolved", "resolutionNote": "Added null check at L42"},
                {"id": "finding-2", "action": "fixed", "resolutionNote": "Handled empty list"},
                {"id": "finding-3", "action": "resolved", "resolutionNote": "Fixed in caller"},
                {"id": "finding-4", "action": "resolved", "resolutionNote": "Cleaned up"},
            ]
        }

        out = prs.apply_incremental_merge(merged, payload, inc_base)
        by_id = {t["id"]: t for t in out["threads"]}

        for fid in ("finding-1", "finding-2", "finding-3"):
            t = by_id[fid]
            self.assertEqual(t["status"], "candidate", f"{fid} must not remain staged")
            self.assertFalse(t.get("stagedForGithub"), f"{fid} must clear stagedForGithub")
            self.assertTrue(t.get("unstagedByUser"), f"{fid} must set unstagedByUser to prevent auto-restaging")
            self.assertTrue(t.get("resolvedInDelta"), f"{fid} must set resolvedInDelta")
            self.assertTrue(t["title"].startswith("[✅ Resolved in 2222222?]"))

        # Unstaged candidate becomes dismissed when resolved
        self.assertEqual(by_id["finding-4"]["status"], "dismissed")
        self.assertFalse(by_id["finding-4"].get("stagedForGithub"))
        self.assertTrue(by_id["finding-4"].get("resolvedInDelta"))


if __name__ == "__main__":
    unittest.main()
