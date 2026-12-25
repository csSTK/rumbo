import io
import uuid

from PIL import Image
from sqlalchemy import select

from rumbo.common.crypto import get_cipher
from rumbo.common.ratelimit import RateLimiter
from rumbo.common.storage import FileStorage
from rumbo.journal.models import JournalPhoto
from tests.helpers.bookings import mpo_bytes
from tests.journal.conftest import gps_exif, make_image, member, setup, stored_files, upload


async def test_upload_strips_exif_and_returns_metadata(make_actor, storage: FileStorage) -> None:  # type: ignore[no-untyped-def]
    a, t, d = await setup(make_actor, storage)
    r = await upload(a, t, d, make_image("JPEG", exif=gps_exif()))
    assert r.status_code == 201, r.text
    body = r.json()
    assert body["width"] == 800 and body["height"] == 600
    assert body["content_type"] == "image/jpeg"
    assert body["taken_at"].startswith("2026-05-01T10:30:00")
    assert body["caption"] is None and body["day_id"] == d
    assert "storage_key" not in body and "thumb_key" not in body
    got = await a.get(f"/api/trips/{t}/photos/{body['id']}/file")
    assert got.status_code == 200 and got.headers["content-type"] == "image/jpeg"
    img = Image.open(io.BytesIO(got.content))
    assert not img.getexif() and b"SecretCam" not in got.content
    assert "exif" not in img.info


async def test_thumbnail_is_small_and_served(make_actor, storage: FileStorage) -> None:  # type: ignore[no-untyped-def]
    a, t, d = await setup(make_actor, storage)
    pid = (await upload(a, t, d, make_image("PNG", (2000, 1000)), "image/png")).json()["id"]
    r = await a.get(f"/api/trips/{t}/photos/{pid}/thumb")
    assert r.status_code == 200
    img = Image.open(io.BytesIO(r.content))
    assert max(img.size) == 400 and img.size[0] > img.size[1]
    assert r.headers["x-content-type-options"] == "nosniff"
    assert "private" in r.headers["cache-control"]
    full = await a.get(f"/api/trips/{t}/photos/{pid}/file")
    assert full.headers["content-type"] == "image/png"


async def test_orientation_is_applied(make_actor, storage: FileStorage) -> None:  # type: ignore[no-untyped-def]
    a, t, d = await setup(make_actor, storage)
    r = await upload(a, t, d, make_image("JPEG", (800, 600), gps_exif(orientation=6)))
    assert (r.json()["width"], r.json()["height"]) == (600, 800)


async def test_webp_accepted(make_actor, storage: FileStorage) -> None:  # type: ignore[no-untyped-def]
    a, t, d = await setup(make_actor, storage)
    r = await upload(a, t, d, make_image("WEBP"), "image/webp")
    assert r.status_code == 201 and r.json()["content_type"] == "image/webp"


async def test_files_are_encrypted_at_rest(make_actor, storage: FileStorage) -> None:  # type: ignore[no-untyped-def]
    a, t, d = await setup(make_actor, storage)
    await upload(a, t, d, make_image())
    files = stored_files(storage)
    assert len(files) == 2
    for f in files:
        assert not f.read_bytes().startswith(b"\xff\xd8")


async def test_rejects_non_images_and_declared_mismatch(make_actor, storage: FileStorage) -> None:  # type: ignore[no-untyped-def]
    a, t, d = await setup(make_actor, storage)
    assert (await upload(a, t, d, b"%PDF-1.4 hi", "image/jpeg")).status_code == 415
    assert (await upload(a, t, d, b"<html></html>", "image/png")).status_code == 415
    assert (await upload(a, t, d, make_image("PNG"), "image/jpeg")).status_code == 415
    assert (await upload(a, t, d, make_image("GIF"), "image/gif")).status_code == 415
    assert (await upload(a, t, d, b"\xff\xd8\xff\xe0" + b"x" * 50)).status_code == 415  # truncated
    assert stored_files(storage) == []


async def test_size_and_pixel_caps(make_actor, storage: FileStorage) -> None:  # type: ignore[no-untyped-def]
    a, t, d = await setup(make_actor, storage, max_bytes=1000)
    assert (
        await upload(a, t, d, make_image("PNG", (300, 300), noisy=True), "image/png")
    ).status_code == 413
    a2, t2, d2 = await setup(make_actor, storage)
    big = make_image("PNG", (12000, 12000))  # compresses to little, but too many pixels
    assert (await upload(a2, t2, d2, big, "image/png")).status_code == 413
    assert stored_files(storage) == []


async def test_list_orders_by_taken_at_then_created(make_actor, storage: FileStorage) -> None:  # type: ignore[no-untyped-def]
    a, t, d = await setup(make_actor, storage)
    late = (await upload(a, t, d, make_image("JPEG", exif=gps_exif("2026:05:01 18:00:00")))).json()
    early = (await upload(a, t, d, make_image("JPEG", exif=gps_exif("2026:05:01 08:00:00")))).json()
    r = await a.get(f"/api/trips/{t}/days/{d}/photos")
    assert [p["id"] for p in r.json()] == [early["id"], late["id"]]


async def test_roles_and_scoping(make_actor, storage: FileStorage) -> None:  # type: ignore[no-untyped-def]
    a, t, d = await setup(make_actor, storage)
    pid = (await upload(a, t, d, make_image())).json()["id"]
    viewer = await member(make_actor, storage, "v@example.com")
    stranger = await member(make_actor, storage, "s@example.com")
    assert (await a.invite(t, "v@example.com", "viewer")).status_code == 201
    assert (await viewer.get(f"/api/trips/{t}/photos/{pid}/file")).status_code == 200
    assert (await viewer.get(f"/api/trips/{t}/days/{d}/photos")).status_code == 200
    assert (await upload(viewer, t, d, make_image())).status_code == 403
    assert (await viewer.delete(f"/api/trips/{t}/photos/{pid}")).status_code == 403
    assert (await stranger.get(f"/api/trips/{t}/photos/{pid}/file")).status_code == 404
    assert (await stranger.get(f"/api/trips/{t}/days/{d}/photos")).status_code == 404
    other_trip = (await a.post("/api/trips", {"title": "B", "travel_style": "road_trip"})).json()[
        "id"
    ]
    assert (await a.get(f"/api/trips/{other_trip}/photos/{pid}/file")).status_code == 404
    assert (await upload(a, other_trip, d, make_image())).status_code == 404
    assert (await upload(a, t, str(uuid.uuid4()), make_image())).status_code == 404


async def test_caption_patch_and_cap(make_actor, storage: FileStorage) -> None:  # type: ignore[no-untyped-def]
    a, t, d = await setup(make_actor, storage)
    pid = (await upload(a, t, d, make_image())).json()["id"]
    r = await a.patch(f"/api/trips/{t}/photos/{pid}", {"caption": "Beach"})
    assert r.status_code == 200 and r.json()["caption"] == "Beach"
    assert (
        await a.patch(f"/api/trips/{t}/photos/{pid}", {"caption": "x" * 501})
    ).status_code == 422
    r = await a.patch(f"/api/trips/{t}/photos/{pid}", {"caption": None})
    assert r.json()["caption"] is None


async def test_delete_removes_row_and_blobs_only_uploader_or_owner(  # type: ignore[no-untyped-def]
    make_actor, storage: FileStorage, db_session
) -> None:
    a, t, d = await setup(make_actor, storage)
    editor = await member(make_actor, storage, "e@example.com")
    assert (await a.invite(t, "e@example.com", "editor")).status_code == 201
    mine = (await upload(editor, t, d, make_image())).json()["id"]
    other = (await upload(a, t, d, make_image())).json()["id"]
    assert (await editor.delete(f"/api/trips/{t}/photos/{other}")).status_code == 403
    assert (await editor.delete(f"/api/trips/{t}/photos/{mine}")).status_code == 204
    assert len(stored_files(storage)) == 2
    assert (await a.delete(f"/api/trips/{t}/photos/{other}")).status_code == 204
    assert stored_files(storage) == []
    assert (await a.get(f"/api/trips/{t}/photos/{other}/file")).status_code == 404
    assert list(await db_session.scalars(select(JournalPhoto))) == []


async def test_upload_rate_limited(make_actor, storage: FileStorage) -> None:  # type: ignore[no-untyped-def]
    a, t, d = await setup(make_actor, storage)
    # A small limit with an hour-long window: the outcome cannot depend on how fast uploads run.
    a.app.state.photo_upload_limiter = RateLimiter(3, 3600.0)
    data = make_image("JPEG", (20, 20))
    codes = [(await upload(a, t, d, data)).status_code for _ in range(4)]
    assert codes == [201, 201, 201, 429]


async def test_original_is_resized_to_2560(make_actor, storage: FileStorage) -> None:  # type: ignore[no-untyped-def]
    a, t, d = await setup(make_actor, storage)
    r = await upload(a, t, d, make_image("JPEG", (4000, 3000)))
    assert (r.json()["width"], r.json()["height"]) == (2560, 1920)
    got = await a.get(f"/api/trips/{t}/photos/{r.json()['id']}/file")
    assert Image.open(io.BytesIO(got.content)).size == (2560, 1920)
    small = await upload(a, t, d, make_image("JPEG", (800, 600)))
    assert (small.json()["width"], small.json()["height"]) == (800, 600)  # never upscaled


async def test_photo_cap_is_15_mb_by_default(make_actor, storage: FileStorage) -> None:  # type: ignore[no-untyped-def]
    a, t, d = await setup(make_actor, storage)
    ok = make_image("PNG", (1500, 3000), noisy=True)  # ~13.5 MB of noise
    assert 10 * 1024 * 1024 < len(ok) < 15 * 1024 * 1024
    assert (await upload(a, t, d, ok, "image/png")).status_code == 201
    too_big = ok + b"\0" * (3 * 1024 * 1024)
    assert (await upload(a, t, d, too_big, "image/png")).status_code == 413


async def test_stored_original_and_thumb_carry_no_metadata(  # type: ignore[no-untyped-def]
    make_actor, storage: FileStorage, db_session
) -> None:
    a, t, d = await setup(make_actor, storage)
    source = make_image("JPEG", (3000, 2000), gps_exif())
    # The fixture really carries GPS and the camera make going in.
    assert Image.open(io.BytesIO(source)).getexif().get_ifd(0x8825)
    assert b"SecretCam" in source
    assert (await upload(a, t, d, source)).status_code == 201
    row = (await db_session.scalars(select(JournalPhoto))).one()
    blobs = {
        "photo": (row.storage_key, "journal-photo"),
        "thumb": (row.thumb_key, "journal-thumb"),
    }
    for name, (key, kind) in blobs.items():
        sealed = await storage.get(key)
        raw = get_cipher().decrypt_bytes(sealed, f"{kind}:{row.day_id}:{key}".encode())
        img = Image.open(io.BytesIO(raw))
        assert not img.getexif().get_ifd(0x8825), name
        assert "exif" not in img.info, name
        assert b"SecretCam" not in raw, name


async def test_multi_picture_jpeg_is_stored_as_plain_first_frame_jpeg(  # type: ignore[no-untyped-def]
    make_actor, storage: FileStorage, db_session
) -> None:
    a, t, d = await setup(make_actor, storage)
    source = mpo_bytes((800, 600), (400, 300), gps=True)
    with Image.open(io.BytesIO(source)) as probe:
        assert probe.format == "MPO" and probe.n_frames == 2
    r = await upload(a, t, d, source)
    assert r.status_code == 201, r.text
    assert r.json()["content_type"] == "image/jpeg"
    assert (r.json()["width"], r.json()["height"]) == (800, 600)
    row = (await db_session.scalars(select(JournalPhoto))).one()
    assert row.content_type == "image/jpeg"
    got = await a.get(f"/api/trips/{t}/photos/{r.json()['id']}/file")
    with Image.open(io.BytesIO(got.content)) as img:
        assert img.format == "JPEG"
        assert img.size == (800, 600)
        assert not img.getexif()
        assert "mpoindex" not in img.info and "mp" not in img.info
    assert b"MPF\x00" not in got.content and b"SecretCameraMaker" not in got.content


async def test_multi_picture_jpeg_over_pixel_limit_is_refused_like_a_jpeg(  # type: ignore[no-untyped-def]
    make_actor, storage: FileStorage
) -> None:
    a, t, d = await setup(make_actor, storage)
    big = mpo_bytes((6000, 5000), (10, 10))  # 30 MP, compresses to little
    with Image.open(io.BytesIO(big)) as probe:
        assert probe.format == "MPO"
    assert (await upload(a, t, d, big)).status_code == 413
    assert stored_files(storage) == []
