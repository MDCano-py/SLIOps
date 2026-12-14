"""Photo retention, permission checks, server-owned metadata and complete parts PDFs."""
import base64
import io

from PIL import Image
from pypdf import PdfReader
from tests.harness import Base


def image_payload():
    buf = io.BytesIO()
    Image.new("RGB", (80, 50), "blue").save(buf, format="PNG")
    return base64.b64encode(buf.getvalue()).decode()


class RequestPhotoPatch(Base):
    def body(self):
        return {"form_type": "parts_request", "location_id": "loc1", "fields": {"Location": "Site 1", "Part number": "Part-A", "Description": "Gasket", "Quantity": "2"}, "lines": [{"part_number": "Part-A", "description": "Gasket", "quantity": "2", "serial_number": ""}, {"part_number": "Part-B", "description": "Second part", "quantity": "3", "serial_number": "Serial-B"}]}

    def test_photo_roundtrip_and_record_revision(self):
        r = self.create("form", self.body(), state="draft", user="employee")
        rid = r["id"]
        body = {"revision": r["revision"], "filename": "part-label.png", "photo": image_payload()}
        self.req("POST", f"/records/{rid}/photos", body, user="employee2", code=404)
        saved = self.req("POST", f"/records/{rid}/photos", body, user="employee").json()
        photo = saved["payload"]["photos"][0]
        retry = self.req("POST", f"/records/{rid}/photos", body, user="employee").json()
        self.assertEqual(saved["revision"], retry["revision"])
        self.assertEqual(len(retry["payload"]["photos"]), 1)
        path = f"/records/{rid}/photos/{photo['id']}?revision={saved['revision']}"
        result = self.req("GET", path, user="employee")
        self.assertEqual(result.headers["content-type"], "image/png")
        self.req("GET", path, user="employee2", code=404)
        submitted = self.req("PUT", f"/records/{rid}", {"kind": "form", "title": r["title"], "payload": self.body(), "state": "submitted", "revision": saved["revision"]}, user="employee").json()
        self.assertEqual(submitted["payload"]["photos"], [photo])
        self.req("GET", path, user="employee")
        self.req("POST", f"/records/{rid}/photos", body, user="employee", code=422)
        pdf = self.req("POST", f"/records/{rid}/export", {"format": "pdf"}, user="employee").content
        rendered = "\n".join(p.extract_text() for p in PdfReader(io.BytesIO(pdf)).pages)
        for expected in ("Part-B", "Serial-B", "part-label.png", photo["sha256"]):
            self.assertIn(expected, rendered.replace("\n", "") if expected == photo["sha256"] else rendered)

    def test_injected_reference_rejected_and_nonimage_rejected(self):
        body = self.body()
        self.create("form", {**body, "photos": [{"object_key": "some-other-object"}]}, state="draft", user="employee", code=422)
        r = self.create("form", body, state="draft", user="employee")
        self.req("POST", f"/records/{r['id']}/photos", {"revision": r["revision"], "filename": "malformed.png", "photo": "bm90IGFuIGltYWdl"}, user="employee", code=422)
        self.assertEqual(self.req("GET", f"/records/{r['id']}", user="employee").json()["revision"], r["revision"])
