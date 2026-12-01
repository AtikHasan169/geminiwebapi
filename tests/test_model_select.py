#!/usr/bin/env python3
"""Tests for model selection in api/gemini_service.py.

Regression tests for the 2026-12-01 bug: every model the user picked
answered back as gemini-3.6-flash, and (after the remote history reset)
as gemini-auto. Two causes, both pinned here:

1. Live-only pool — _merge_candidate_pool returned ONLY the live
   otAQ7b models when discovery succeeded, so canonical names
   (gemini-3.0-flash, gemini-3.5-flash-lite, ...) matched nothing and
   silently fell back to candidates[0] (gemini-auto). The pool must be
   static-first, live models appended only when id+name are unseen.
2. Alias shadowing — the primary catalog entries listed the old model
   names as aliases (e.g. "gemini-3.0-flash" on the hydrogen entry),
   and _select_target_model takes the FIRST match, so the compat
   entries carrying those names were unreachable. Old names must live
   ONLY on their compat entries.
3. Unresolvable live IDs — /api/models offers the live-discovered
   friendly IDs (gemini-everyday-help, gemini-deeper-analysis-neon,
   gemini-code-and-complex-work-carbon), but generation resolves
   models with a cold-cache fast_nonblocking discovery (returns []),
   so those IDs matched nothing and silently fell back. They are
   pinned as compat entries with their real upstream hexes (verified
   against live /api/models 2026-12-01).

Note: the remote catalog has a gemini-auto entry and the default
branch prefers it, so ""/"auto"/"gemini-auto"/"default" resolve to
"gemini-auto" (not gemini-3.6-flash as in the pre-reset tree).

Run offline:  python3 tests/test_model_select.py
"""
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, ROOT)

from api.gemini_service import _select_target_model  # noqa: E402


def select(model, live_models=None):
    selected, label, _thinking, _mode, _wire = _select_target_model(
        live_models or [], model
    )
    return selected, label


class ModelSelectTest(unittest.TestCase):
    def assertResolves(self, requested, model_name, model_number, model_id=None):
        selected, label = select(requested)
        self.assertEqual(
            selected.get("modelName"), model_name, f"{requested!r} -> modelName"
        )
        self.assertEqual(label, model_name, f"{requested!r} -> label")
        self.assertEqual(
            int(selected.get("modelNumber") or 0),
            model_number,
            f"{requested!r} -> modelNumber",
        )
        if model_id is not None:
            self.assertEqual(
                selected.get("modelId"), model_id, f"{requested!r} -> modelId"
            )

    def test_old_names_keep_their_own_label(self):
        # The reported bug: these all answered as gemini-auto / gemini-3.6-flash.
        self.assertResolves("gemini-2.5-flash", "gemini-2.5-flash", 1, "fbb127bbb056c959")
        self.assertResolves("2.5-flash", "gemini-2.5-flash", 1, "fbb127bbb056c959")
        self.assertResolves("gemini-3.0-flash", "gemini-3.0-flash", 1, "56fdd199312815e2")
        self.assertResolves("3.0-flash", "gemini-3.0-flash", 1, "56fdd199312815e2")
        self.assertResolves("gemini-2.5-pro", "gemini-2.5-pro", 3, "e6fa609c3fa255c0")
        self.assertResolves("2.5-pro", "gemini-2.5-pro", 3, "e6fa609c3fa255c0")
        self.assertResolves("gemini-3.0-pro", "gemini-3.0-pro", 8, "95a4c0abcba24364")
        self.assertResolves("3.0-pro", "gemini-3.0-pro", 8, "95a4c0abcba24364")

    def test_current_names_unchanged(self):
        self.assertResolves("gemini-3.6-flash", "gemini-3.6-flash", 1, "fbb127bbb056c959")
        self.assertResolves("gemini-3.5-flash-lite", "gemini-3.5-flash-lite", 6, "cf41b0e0dd7d53e5")
        self.assertResolves("gemini-4-hydrogen", "gemini-4-hydrogen", 1, "56fdd199312815e2")
        self.assertResolves("gemini-4-neon", "gemini-4-neon", 3, "e6fa609c3fa255c0")
        self.assertResolves("gemini-4-carbon", "gemini-4-carbon", 8, "95a4c0abcba24364")

    def test_generic_shortcuts_still_work(self):
        self.assertResolves("flash", "gemini-3.6-flash", 1)
        self.assertResolves("gemini-flash", "gemini-3.6-flash", 1)
        self.assertResolves("thinking", "gemini-4-hydrogen", 1)
        self.assertResolves("pro", "gemini-4-neon", 3)
        self.assertResolves("lite", "gemini-3.5-flash-lite", 6)

    def test_live_friendly_ids_resolve_with_cold_cache(self):
        # Empty live list = the cold-cache generation path. Note
        # Everyday help is Hydrogen's hex (56fdd199312815e2), NOT
        # 3.6-flash's — verified against live /api/models.
        self.assertResolves(
            "gemini-everyday-help", "gemini-everyday-help", 1, "56fdd199312815e2"
        )
        self.assertResolves(
            "gemini-deeper-analysis-neon",
            "gemini-deeper-analysis-neon",
            3,
            "e6fa609c3fa255c0",
        )
        self.assertResolves(
            "gemini-code-and-complex-work-carbon",
            "gemini-code-and-complex-work-carbon",
            8,
            "95a4c0abcba24364",
        )

    def test_default_and_auto_mean_gemini_auto(self):
        for req in ("", "auto", "gemini-auto", "default"):
            self.assertResolves(req, "gemini-auto", 1, "fbb127bbb056c959")

    def test_static_compat_entry_wins_over_live_duplicate(self):
        live = [
            {
                "modelId": "deadbeef",
                "modelName": "gemini-2.5-flash",
                "displayName": "Live 2.5 Flash",
                "modelNumber": 9,
                "isAvailable": True,
            }
        ]
        selected, label = select("gemini-2.5-flash", live_models=live)
        self.assertEqual(selected.get("modelName"), "gemini-2.5-flash")
        self.assertEqual(label, "gemini-2.5-flash")
        self.assertEqual(int(selected.get("modelNumber") or 0), 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
