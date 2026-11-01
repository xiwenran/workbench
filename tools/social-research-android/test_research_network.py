import importlib.util
from pathlib import Path
import unittest
from unittest.mock import Mock, patch

spec=importlib.util.spec_from_file_location("research_network",Path(__file__).with_name("research_network.py"))
module=importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class NetworkPreflightTests(unittest.TestCase):
    def test_shared_research_exit_requires_observed_match_and_disjoint_daily_samples(self):
        with patch.object(module,"public_ip",side_effect=["1.1.1.1","8.8.8.8","1.1.1.1","8.8.8.8","1.1.1.1","9.9.9.9","9.9.9.9"]),patch.object(module,"daily_proxy_port",return_value=7897):
            result=module.compare_exits("8.8.8.8")
        self.assertTrue(result["guestMatchesResearch"])
        self.assertEqual(result["researchExitCount"],2)

    def test_unobserved_guest_or_any_observed_daily_overlap_remains_blocked(self):
        for addresses in (["1.1.1.1"]*5+["9.9.9.9"]*2,
                          ["1.1.1.1","8.8.8.8","1.1.1.1","8.8.8.8","1.1.1.1","9.9.9.9","1.1.1.1"]):
            with self.subTest(addresses=addresses),patch.object(module,"public_ip",side_effect=addresses),patch.object(module,"daily_proxy_port",return_value=7897):
                with self.assertRaisesRegex(RuntimeError,"未匹配|重合"):
                    module.compare_exits("8.8.8.8")

    def test_single_exit_needs_no_extra_research_requests(self):
        with patch.object(module,"public_ip",side_effect=["1.1.1.1","9.9.9.9","9.9.9.9"]) as query,patch.object(module,"daily_proxy_port",return_value=7897):
            self.assertEqual(module.compare_exits("1.1.1.1")["researchExitCount"],1)
        self.assertEqual([c.args for c in query.call_args_list],[(17897,),(7897,),(7897,)])

    def test_exit_sample_failure_propagates_instead_of_accepting_partial_results(self):
        with patch.object(module,"public_ip",side_effect=["1.1.1.1"]+[OSError("sample unavailable")]*4),patch.object(module,"daily_proxy_port",return_value=7897):
            with self.assertRaisesRegex(OSError,"sample unavailable"):
                module.compare_exits("8.8.8.8")

    def test_guest_verification_requires_current_response_nonce(self):
        self.assertIsNone(module.parse_device_ip('{"ip":"1.1.1.1"}',"research_new"))
        self.assertIsNone(module.parse_device_ip('research_old({"ip":"1.1.1.1"});',"research_new"))
        self.assertEqual(module.parse_device_ip('research_new({"ip":"1.1.1.1"});',"research_new"),"1.1.1.1")

    def test_same_public_exit_is_rejected(self):
        with patch.object(module,"public_ip",return_value="1.1.1.1"),patch.object(module,"daily_proxy_port",return_value=7897):
            with self.assertRaisesRegex(RuntimeError,"相同"):
                module.preflight()

    def test_proxy_failure_does_not_try_direct_connection(self):
        with patch.object(module,"public_ip",side_effect=OSError("unreachable")) as query:
            with self.assertRaisesRegex(RuntimeError,"未回退直连"):
                module.preflight()
            query.assert_called_once_with(17897)

    def test_https_uses_connect_tunnel_and_bounds_response(self):
        connection=Mock();connection.getresponse.return_value.status=200
        connection.getresponse.return_value.read.return_value=b'{"ip":"1.1.1.1"}'
        with patch.object(module.http.client,"HTTPSConnection",return_value=connection) as factory:
            self.assertEqual(module.public_ip(17897),"1.1.1.1")
        factory.assert_called_once_with("127.0.0.1",17897,timeout=12)
        connection.set_tunnel.assert_called_once_with("api.ipify.org",443)
        connection.close.assert_called_once()
        connection.getresponse.return_value.read.assert_called_once_with(4097)

    def test_daily_proxy_is_read_from_system_without_allowing_research_port(self):
        with patch.object(module.subprocess,"run",return_value=Mock(stdout='HTTPSProxy : 127.0.0.1\nHTTPSPort : 7899\nHTTPSEnable : 1\n')):
            self.assertEqual(module.daily_proxy_port(),7899)
        with patch.object(module.subprocess,"run",return_value=Mock(stdout='HTTPSProxy : 127.0.0.1\nHTTPSPort : 17897\nHTTPSEnable : 1\n')):
            with self.assertRaisesRegex(RuntimeError,"冲突"):
                module.daily_proxy_port()

    def test_disabled_https_uses_default_route_even_when_http_proxy_is_enabled(self):
        for output in ('HTTPSEnable : 0\nHTTPEnable : 1\nHTTPProxy : 127.0.0.1\nHTTPPort : 7897\n',
                       'HTTPSProxy : 127.0.0.1\nHTTPSPort : 7897\nHTTPSEnable : 0\n', ''):
            with self.subTest(output=output), patch.object(module.subprocess,"run",return_value=Mock(stdout=output)):
                self.assertIsNone(module.daily_proxy_port())

    def test_default_route_https_does_not_create_connect_tunnel(self):
        connection=Mock();connection.getresponse.return_value.status=200
        connection.getresponse.return_value.read.return_value=b'{"ip":"1.1.1.1"}'
        with patch.object(module.http.client,"HTTPSConnection",return_value=connection) as factory:
            self.assertEqual(module.public_ip(None),"1.1.1.1")
        factory.assert_called_once_with("api.ipify.org",443,timeout=12)
        connection.set_tunnel.assert_not_called()
        connection.close.assert_called_once()

    def test_https_exceptions_choose_default_route_only_when_target_matches(self):
        proxy='HTTPSEnable : 1\nHTTPSProxy : 127.0.0.1\nHTTPSPort : 7899\n'
        for pattern,expected in (("api.ipify.org",None),("*.ipify.org",None),(".ipify.org",None),
                                 ("localhost",7899),("*.local",7899),("not-api.ipify.org",7899)):
            output=proxy+'ExceptionsList : <array> {\n  0 : '+pattern+'\n}\n'
            with self.subTest(pattern=pattern),patch.object(module.subprocess,"run",return_value=Mock(stdout=output)):
                self.assertEqual(module.daily_proxy_port(),expected)

    def test_pac_auto_discovery_and_socks_only_are_explicitly_unsupported(self):
        for output in ('ProxyAutoConfigEnable : 1\nHTTPSEnable : 1\nHTTPSProxy : localhost\nHTTPSPort : 7899\n',
                       'ProxyAutoDiscoveryEnable : 1\n','SOCKSEnable : 1\nHTTPSEnable : 0\n'):
            with self.subTest(output=output),patch.object(module.subprocess,"run",return_value=Mock(stdout=output)),self.assertRaisesRegex(RuntimeError,"无法准确复现"):
                module.daily_proxy_port()

    def test_only_enabled_https_proxy_is_used_and_requires_loopback(self):
        output='HTTPSEnable : 1\nHTTPSProxy : localhost\nHTTPSPort : 7899\nSOCKSEnable : 1\nHTTPEnable : 1\nHTTPPort : 7897\n'
        with patch.object(module.subprocess,"run",return_value=Mock(stdout=output)):
            self.assertEqual(module.daily_proxy_port(),7899)
        with patch.object(module.subprocess,"run",return_value=Mock(stdout=output.replace('localhost','proxy.example.com'))),self.assertRaisesRegex(RuntimeError,"不是本机入口"):
            module.daily_proxy_port()

    def test_preflight_compares_fixed_research_proxy_with_system_default_route(self):
        with patch.object(module,"daily_proxy_port",return_value=None),patch.object(module,"public_ip",side_effect=['1.1.1.1','8.8.8.8']) as query:
            self.assertTrue(module.preflight()["differentFromDaily"])
        self.assertEqual([call.args for call in query.call_args_list],[(17897,),(None,)])

    def test_actual_research_connection_failure_never_tries_default_route(self):
        connection=Mock();connection.request.side_effect=OSError('research proxy unavailable')
        with patch.object(module.http.client,"HTTPSConnection",return_value=connection) as factory,self.assertRaisesRegex(RuntimeError,"未回退直连"):
            module.preflight()
        factory.assert_called_once_with("127.0.0.1",17897,timeout=12)
        connection.close.assert_called_once()
