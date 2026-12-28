"""The agent ID is the full 256-bit fingerprint of the agent's key."""

import re

import pytest

import interim_records
import tip_agentic as ta
from test_tip_agentic import T0, World, decision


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
