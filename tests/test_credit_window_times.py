from modules.usage_core import parse_workbuddy_resource_summary


def test_credit_expiry_is_not_a_reset(monkeypatch):
    monkeypatch.setattr("modules.usage_core.time.time", lambda: 1796083200)
    groups = [dict(Name='A', Total=3, Remain=2, ExpireTime='2027-01-01T00:00:00Z'),
              dict(Name='B', Total=4, Remain=1, ResetTime='2026-12-02T00:00:00Z', EndTime='2027-02-01T00:00:00Z')]
    _, a, b = parse_workbuddy_resource_summary({'CreditGroups': groups})['windows']
    assert not a['reset_at_iso'] and a['expires_at_iso'] == groups[0]['ExpireTime']
    assert (b['reset_at_iso'], b['expires_at_iso']) == (groups[1]['ResetTime'], groups[1]['EndTime'])
