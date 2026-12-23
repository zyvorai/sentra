# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import json
import tempfile
import unittest
from unittest.mock import Mock, patch

from sentra_behavior import _journal
from sentra_desk import TeamsDesk, audit, queue
from sentra_harness import _digest
from test_experiments import uid


class Desk(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.root = root.name
        self.desk = TeamsDesk(root.name, uid(1), {uid(2): "amy", uid(3): "bob", uid(4): "eve"},
                              responders=[uid(2), uid(3)])
        self.client = Mock()
        self.record = dict(id=uid(5), session_id=uid(6), status="pending", prompt="private")
        self.inbox = dict(user_id="amy", pending_approvals=[self.record])
        self.client._request.return_value = self.inbox

    def card(self):
        return self.desk.approval(uid(1), uid(2), self.client, uid(5), reviewed=_digest(self.record))

    def click(self, card, user=2, index=0, channel="personal"):
        activity = {"type":"message", "channelId":"msteams", "channelData":{"tenant":{"id":uid(1)}},
                    "from":{"aadObjectId":uid(user)}, "conversation":{"conversationType":channel},
                    "value":card["content"]["actions"][index]["data"]}
        return self.desk.handle_verified(activity, client=self.client)

    def test_verified_click_and_replay(self):
        card = self.card()
        self.assertNotIn("private", json.dumps(card))
        self.client._request.side_effect = [self.inbox, dict(self.record, status="approved")]
        self.assertEqual(self.click(card)["status"], "approved")
        self.client._request.assert_called_with("POST", "approvals/"+uid(5), dict(decision="approved", scope="once"))
        for index in (0, 1):
            with self.assertRaises(ValueError):
                self.click(card, index=index)

    def test_identity(self):
        card = self.card()
        with self.assertRaises(ValueError):
            self.click(card, user=3)
        with self.assertRaises(ValueError):
            self.click(card, channel="groupChat")
        with self.assertRaises(ValueError):
            self.desk.approval(uid(99), uid(2), self.client, uid(5))
        self.inbox["user_id"] = "bob"
        with self.assertRaises(ValueError):
            self.click(card)
        self.assertTrue(all(c.args[0] == "GET" for c in self.client._request.call_args_list))

    def test_signed_and_stale(self):
        card = self.card()
        self.record["sign"] = {"challenge":"secret"}
        self.assertEqual(self.card()["content"]["actions"], [])
        with self.assertRaises(ValueError):
            self.click(card)
        self.assertTrue(all(c.args[0] == "GET" for c in self.client._request.call_args_list))

    def test_timeout(self):
        card = self.card()
        self.client._request.side_effect = [self.inbox, TimeoutError()]
        with self.assertRaises(TimeoutError):
            self.click(card, index=1)
        with self.assertRaises(ValueError):
            self.click(card)
        self.assertEqual(sum(c.args[0]=="POST" for c in self.client._request.call_args_list), 1)

    def test_expired(self):
        with patch("sentra_desk.time.time", return_value=100):
            card = self.card()
        with self.assertRaises(ValueError):
            self.click(card)

    def event(self, state, review="a"):
        with _journal(self.root) as db:
            db.execute("INSERT INTO incidents(session,body) VALUES (?,?)",
                       (uid(6), json.dumps(dict(state=state, review=review))))

    def test_claim_resolve_reopen(self):
        self.event("sample")
        self.event("reserved")
        self.event("alert", "b")
        self.assertEqual(len(queue(self.root)), 2)
        self.assertEqual(queue(self.root, after=2)[0]["review"], "b")
        def card(user):
            return self.desk.incident(uid(1), uid(user), "a")
        with self.assertRaises(ValueError):
            card(4)
        stale = card(3)
        self.assertEqual(self.click(card(2))["status"], "claimed")
        with self.assertRaises(ValueError):
            self.click(stale, user=3)
        self.assertEqual(card(3)["content"]["actions"], [])
        self.assertEqual(self.click(card(2), index=1)["status"], "resolved")
        self.assertEqual([e["action"] for e in audit(self.root, "a")], ["claim", "resolve"])
        self.event("unconfirmed")
        self.assertEqual(queue(self.root)[-1]["state"], "unconfirmed")
        self.assertEqual(queue(self.root, status="resolved"), [])

    def test_two_cards_one_attempt(self):
        from sentra_desk import decision_status
        first, second = self.card(), self.card()
        self.client._request.side_effect = [self.inbox, TimeoutError(), self.inbox]
        with self.assertRaises(TimeoutError):
            self.click(first, index=1)
        with self.assertRaisesRegex(ValueError, "already reserved"):
            self.click(second)
        status = decision_status(self.root, uid(5))
        self.assertEqual((status["decision"], status["state"]), ("denied", "reserved"))
        self.assertEqual(sum(c.args[0]=="POST" for c in self.client._request.call_args_list), 1)

    def start_offer(self):
        self.event("alert")
        self.click(self.desk.incident(uid(1), uid(2), "a"))
        return self.desk.offer_card(uid(1), uid(2), "a", uid(3))

    def test_handoff_and_stale_owner(self):
        offer = self.start_offer()
        self.assertEqual(self.click(offer)["owner"], "amy")
        self.assertEqual(self.desk.incoming(uid(1), uid(3)), ["a"])
        self.assertEqual(self.desk.incoming(uid(1), uid(2)), [])
        sender = self.desk.incident(uid(1), uid(2), "a")
        receiver = self.desk.incident(uid(1), uid(3), "a")
        with self.assertRaises(ValueError):
            self.click(receiver)
        self.assertEqual(self.click(receiver, user=3)["owner"], "bob")
        with self.assertRaises(ValueError):
            self.click(sender, index=1)
        with self.assertRaises(ValueError):
            self.click(receiver, user=3)
        self.assertEqual(self.desk.incoming(uid(1), uid(3)), [])
        self.assertEqual([r["action"] for r in audit(self.root, "a")], ["claim", "offered to bob", "accept"])

    def test_offer_roster(self):
        offer = self.start_offer()
        with self.assertRaises(ValueError):
            self.desk.offer_card(uid(1), uid(2), "a", uid(4))
        self.desk.responders.remove(uid(3))
        with self.assertRaises(ValueError):
            self.click(offer)
        with self.assertRaises(ValueError):
            TeamsDesk(self.root, uid(1), {uid(2): "amy", uid(3): "amy"}, responders=[uid(2), uid(3)])

    def test_new_evidence_invalidates_handoff(self):
        self.click(self.start_offer())
        receiver = self.desk.incident(uid(1), uid(3), "a")
        self.event("unconfirmed")
        with self.assertRaises(ValueError):
            self.click(receiver, user=3)
        self.assertEqual(self.desk.incoming(uid(1), uid(3)), [])
        self.assertEqual(queue(self.root)[0]["status"], "open")
