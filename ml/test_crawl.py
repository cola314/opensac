"""crawl.fetch_detail 파싱 테스트 — HTTP 는 mock."""
import unittest
from unittest import mock

import crawl

PAGE = """<ul class="cwa-tab"><li>공연정보</li><li> 작품소개 </li></ul>
<div class="cwa-tab-list"><div class="ctl-sub">기본 정보</div>
<div class="x ctl-sub"><p>베토벤</p> <p>교향곡 5번</p></div></div>"""


class FetchDetailTest(unittest.TestCase):
    def detail(self, html):
        with mock.patch.object(crawl.requests, "get", return_value=mock.Mock(text=html)):
            return crawl.fetch_detail(1)

    def test_intro_tab(self):
        self.assertEqual(self.detail(PAGE), "베토벤교향곡 5번")

    def test_missing(self):
        self.assertIsNone(self.detail("<p>없음</p>"))
        self.assertIsNone(self.detail(PAGE.replace("작품소개", "예매")))


if __name__ == "__main__":
    unittest.main()
