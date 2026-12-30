"""The agent ID is the full 256-bit fingerprint of the agent's first key, and it stays when the key changes."""

import re

import pytest

import interim_records
import tip_agentic as ta
from test_tip_agentic import DOCS, HOUR, PLAN, T0, World, decision


def test_the_id_is_the_full_fingerprint_and_matches_the_agent_record():
    key = ta.Signer.generate().public_key_hex
    assert re.fullmatch(r"tip-agent:[0-9a-f]{64}", ta.agent_id(key))
    assert ta.agent_id(key) == "tip-agent:" + interim_records.thumbprint(key)


@pytest.mark.parametrize("name", ["the first 16 characters", "one character changed"])
def test_a_request_under_another_id_is_refused(name, monkeypatch):
    w = World()
    full = ta.agent_id
    wrong = {"the first 16 characters": lambda k: full(k)[:26],
             "one character changed": lambda k: full(k)[:-1] + ("0" if full(k)[-1] != "0" else "1")}[name]
    monkeypatch.setattr(ta, "agent_id", wrong)
    request = w.edit()
    monkeypatch.setattr(ta, "agent_id", full)
    assert decision(w.submit(request)) == ("rejected", "agent id does not match the signing key")


@pytest.mark.parametrize("key", ["", "not hex", "abc", None, 7])
def test_a_key_that_is_not_hex_names_no_agent(key):
    assert ta._names_key("tip-agent:" + "0" * 64, key) is False


@pytest.mark.parametrize("key", ["not hex", "abc"])
def test_an_agent_record_with_a_broken_key_is_refused_not_a_crash(key):
    w = World()
    record = w.principal.sign_body({
        "schema": ta.SCHEMA, "type": "agent_record", "principal": w.principal_id,
        "principal_key": w.principal.public_key_hex, "agent_key": key, "agent": "tip-agent:" + "0" * 64,
        "registered_at": T0})
    with pytest.raises(ValueError, match="invalid or unauthorized Agent Record"):
        w.directory.register_agent(record)


# --- The agent changes its key and keeps its ID -------------------------------

HASHES = tuple(ta.shake256(x) for x in ("code", "model", "prompt"))


class Changed(World):
    """An agent that acts, changes its key at T0 + 1000 and goes on under the same ID."""

    def __init__(self):
        super().__init__()
        self.id = ta.agent_id(self.agent.public_key_hex)
        self.first = ta.issue_agent_record(self.principal, self.principal_id, self.agent.public_key_hex, *HASHES, T0 - 1)
        self.directory.register_agent(self.first)
        self.before = self.act(self.agent, self.first, self.mandate(self.agent))
        self.new = ta.Signer.generate()
        self.record = ta.change_agent_key(self.principal, self.principal_id, self.first, self.new, T0 + 1000)

    def mandate(self, signer):
        return ta.issue_delegation(self.principal, self.principal_id, signer.public_key_hex,
                                   ta.make_scope(["edit"], [DOCS]), T0 - HOUR, T0 + HOUR, subject=self.id)

    def act(self, signer, record, mandate, identity=None, content=b"balance=+100"):
        request = ta.make_request(signer, [ta.record_id(mandate)], "edit", PLAN, self.now, content=content,
                                  base=self.gw.store[PLAN], agent_record=record, agent_identity=identity or self.id)
        out = self.gw.submit(request, [mandate], (), content)
        return request, out, ta.evidence_bundle(request, out, [mandate], ())

    def change(self):
        self.directory.register_agent(self.record)
        self.now = T0 + 2000
        return self


def test_after_a_key_change_the_agent_acts_under_its_first_id():
    w = Changed().change()
    request, out, bundle = w.act(w.new, w.record, w.mandate(w.new))
    assert decision(out) == ("committed", "")
    assert request["body"]["agent"] == out["receipt"]["body"]["agent"] == w.id
    assert w.id != ta.agent_id(w.new.public_key_hex)
    verdict = ta.verify_evidence(bundle, w.directory)
    assert (verdict.status, verdict.answers["which_agent"]["agent"]) == (ta.VALID, w.id)
    assert w.directory.agent_key_history(w.id) == [
        {"key": w.agent.public_key_hex, "from": T0 - 1, "until": T0 + 1000},
        {"key": w.new.public_key_hex, "from": T0 + 1000, "until": None}]


def test_what_the_old_key_did_before_the_change_still_verifies():
    w = Changed().change()
    assert ta.verify_evidence(w.before[2], w.directory).status == ta.VALID


def test_the_old_key_stops_at_the_change_and_not_earlier():
    w = Changed()
    w.directory.register_agent(w.record)
    old = w.mandate(w.agent)
    w.now = T0 + 999
    assert decision(w.act(w.agent, w.first, old)[1]) == ("committed", "")
    w.now = T0 + 1000
    assert decision(w.act(w.agent, w.first, old)[1]) == ("rejected", "agent id does not match the signing key")


def test_a_mandate_to_the_old_key_does_not_carry_over_to_the_new_one():
    w = Changed().change()
    _, out, _ = w.act(w.new, w.record, w.mandate(w.agent))
    assert out["receipt"]["body"]["decision"] == "rejected"
    assert "subject id does not match its key" in out["receipt"]["body"]["reason"]


def test_the_new_key_has_no_second_id():
    w = Changed().change()
    own = ta.agent_id(w.new.public_key_hex)
    assert decision(w.act(w.new, w.record, w.mandate(w.new), identity=own)[1]) == (
        "rejected", "agent id does not match the signing key")


def test_an_id_from_the_new_key_cannot_be_registered_as_another_agent():
    w = Changed().change()
    again = ta.issue_agent_record(w.principal, w.principal_id, w.new.public_key_hex, *HASHES, T0 + 1500)
    with pytest.raises(ValueError, match="belongs to another agent"):
        w.directory.register_agent(again)


def _resigned(w, signer=None, drop=(), **fields):
    body = {k: v for k, v in {**w.record["body"], **fields}.items() if k not in ("sig_alg", "hash_alg", *drop)}
    return {**w.principal.sign_body(body), "agent_key_sig": (signer or w.new).sign_body(body)["sig"]}


@pytest.mark.parametrize("name, build, reason", [
    ("the new key did not sign", lambda w: {k: v for k, v in w.record.items() if k != "agent_key_sig"}, "signed by the new key"),
    ("another key signed for it", lambda w: _resigned(w, w.rogue), "signed by the new key"),
    ("the replaced key is not named", lambda w: _resigned(w, drop=("previous_key",)), "names the key it replaces"),
    ("another key is named as replaced", lambda w: _resigned(w, previous_key=w.rogue.public_key_hex), "names the key it replaces"),
    ("the change lies in the past", lambda w: _resigned(w, registered_at=T0 - 1), "forward in time"),
    ("the principal did not sign", lambda w: {**w.record, "sig": w.first["sig"]}, "invalid or unauthorized"),
    ("another principal", lambda w: ta.change_agent_key(w.impostor, w.impostor_id, w.first, w.new, T0 + 1000),
     "principal cannot be replaced"),
    ("a new key without a first record", lambda w: _resigned(w, agent="tip-agent:" + "0" * 64), "invalid or unauthorized"),
], ids=lambda v: v if isinstance(v, str) else "")
def test_a_key_change_that_is_refused(name, build, reason):
    w = Changed()
    with pytest.raises(ValueError, match=reason):
        w.directory.register_agent(build(w))
    assert len(w.directory.agent_key_history(w.id)) == 1


def test_a_replaced_key_does_not_come_back():
    w = Changed().change()
    back = ta.change_agent_key(w.principal, w.principal_id, w.record, w.agent, T0 + 3000)
    with pytest.raises(ValueError, match="does not come back"):
        w.directory.register_agent(back)


def test_a_key_of_another_agent_cannot_be_taken_over():
    w = Changed()
    w.directory.register_agent(ta.issue_agent_record(w.principal, w.principal_id, w.new.public_key_hex, *HASHES, T0))
    with pytest.raises(ValueError, match="belongs to another agent"):
        w.directory.register_agent(w.record)


def test_new_code_can_be_registered_under_the_current_key_after_a_change():
    w = Changed().change()
    update = ta.issue_agent_record(w.principal, w.principal_id, w.new.public_key_hex, ta.shake256("code 2"),
                                   *HASHES[1:], T0 + 1500, agent=w.id)
    w.directory.register_agent(update)
    assert decision(w.act(w.new, update, w.mandate(w.new))[1]) == ("committed", "")
    assert len(w.directory.agent_key_history(w.id)) == 2


def test_a_second_key_change_keeps_the_first_id():
    w = Changed().change()
    third = ta.Signer.generate()
    record = ta.change_agent_key(w.principal, w.principal_id, w.record, third, T0 + 1800)
    w.directory.register_agent(record)
    assert decision(w.act(third, record, w.mandate(third))[1]) == ("committed", "")
    assert [p["key"] for p in w.directory.agent_key_history(w.id)] == [
        s.public_key_hex for s in (w.agent, w.new, third)]


def test_revocations_by_an_agent_follow_its_current_key():
    w = Changed().change()
    old = ta.issue_revocation(w.agent, w.id, "0" * 64, w.now)
    new = ta.issue_revocation(w.new, w.id, "0" * 64, w.now)
    assert w.directory.publish_revocation(old, w.now) is None
    assert w.directory.publish_revocation(new, w.now) == ta.record_id(new)


def test_claims_before_and_after_the_change_match_their_receipts():
    w = Changed()
    first = ta.claim_from_outcome(w.agent, w.before[0], w.before[1], w.now)
    w.change()
    request, out, _ = w.act(w.new, w.record, w.mandate(w.new))
    second = ta.claim_from_outcome(w.new, request, out, w.now)
    receipts = [w.before[1]["receipt"], out["receipt"]]
    assert ta.reconcile([first, second], receipts, agent=w.id, directory=w.directory).clean
    assert not ta.reconcile([first, second], receipts, agent=w.id).clean  # the ID alone does not show the change


def test_two_identical_records_are_one_registration():
    w = Changed().change()
    assert w.directory.register_agent(w.record) == ta.record_id(w.record)
    assert len(w.directory.agent_key_history(w.id)) == 2


def test_a_verifier_that_knows_the_change_refuses_what_a_site_let_through():
    w = Changed()
    w.now = T0 + 2000  # the site has not heard of the change yet, so the old key still gets through
    _, out, bundle = w.act(w.agent, w.first, w.mandate(w.agent))
    assert decision(out) == ("committed", "")
    w.directory.register_agent(w.record)
    verdict = ta.verify_evidence(bundle, w.directory)
    assert (verdict.status, verdict.reasons) == (ta.INVALID, ["agent's request signature invalid"])


def test_the_record_check_alone_refuses_the_old_key():
    w = Changed().change()
    body = {**w.before[0]["body"]}
    result = ta.check_agent_record(body, w.directory, w.principal_id, w.now)
    assert (result.status, result.reason) == (ta.INVALID, "the agent has changed its key")


def test_a_record_that_keeps_the_key_cannot_call_itself_a_change():
    w = Changed()
    record = _resigned(w, w.agent, agent_key=w.agent.public_key_hex)
    with pytest.raises(ValueError, match="does not change the key"):
        w.directory.register_agent(record)
