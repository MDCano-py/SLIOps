"""Solo vendor intake, saved drafts, all-section submit and authorized PDF rendering."""
import io

from pypdf import PdfReader
from tests.harness import Base, vendor_fixture


class VendorPatch(Base):
    def test_solo_submit_is_atomic_and_drafts_recover(self):
        rid = self.vendor(owners=('employee',) * 4)['id']
        for i in range(4):
            self.section(rid, i, vendor_fixture(i) if i != 3 else {**vendor_fixture(i), 'ap_email': ''}, 'employee', submit=False)
        r = self.req('GET', f'/records/{rid}', user='employee').json()
        versions = {str(i): s['version'] for i, s in enumerate(r['payload']['sections'])}
        self.req('POST', f'/vendor/{rid}/submit-owned', {'versions': versions}, user='employee', code=422)
        r = self.req('GET', f'/records/{rid}', user='employee').json()
        self.assertFalse(any(s['submitted_at'] for s in r['payload']['sections']))
        self.section(rid, 3, vendor_fixture(3), 'employee', submit=False)
        r = self.req('GET', f'/records/{rid}', user='employee').json()
        versions = {str(i): s['version'] for i, s in enumerate(r['payload']['sections'])}
        done = self.req('POST', f'/vendor/{rid}/submit-owned', {'versions': versions}, user='employee').json()
        self.assertEqual(done['payload']['stage'], 'review')
        self.assertTrue(all(s['submitted_by'] == 'employee@example.test' for s in done['payload']['sections']))

    def test_retry_does_not_write_duplicate_revision(self):
        rid = self.vendor(owners=('employee',) * 4)['id']
        a = self.section(rid, 1, vendor_fixture(1), 'employee', submit=False, version=1)
        b = self.section(rid, 1, vendor_fixture(1), 'employee', submit=False, version=1)
        self.assertEqual(a['revision'], b['revision'])
        self.section(rid, 1, {**vendor_fixture(1), 'city': 'Different'}, 'employee', submit=False, version=1, code=409)

    def test_pdf_uses_authorized_projection_and_versioned_layout(self):
        rid = self.vendor()['id']
        self.section(rid, 0, {**vendor_fixture(0), 'service': 'private service detail'}, 'employee', submit=False)
        self.section(rid, 3, vendor_fixture(3), 'op3', submit=False)
        for user, secret in [('op', 'private service detail'), ('employee', '00-0000000')]:
            result = self.req('POST', f'/records/{rid}/export', {'format': 'pdf'}, user=user)
            content = '\n'.join(p.extract_text() for p in PdfReader(io.BytesIO(result.content)).pages)
            self.assertIn('VENDOR ONBOARDING', content)
            self.assertIn('Restricted to authorized participants', content)
            self.assertNotIn(secret, content)
        with self.db.tx() as q:
            self.assertEqual(q.one('SELECT renderer FROM exports')['renderer'], 'vendor-intake-v1')
