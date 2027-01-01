# SPDX-License-Identifier: LGPL-2.1-or-later
import os, struct, sys, tempfile
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import dphub_core as c
FW = open(sys.argv[1], "rb").read()

class FakeAux:
    """Nachbau des Remote-Control-Protokolls. NOR-Flash: Schreiben kann nur Bits loeschen."""
    def __init__(s, flash, ver, board=0x0213, bad_writes=0):
        s.flash = bytearray(flash); s.r = bytearray(0x600); s.on = False; s.resets = 0; s.erases = 0
        s.r[0x500:0x503] = c.OUI; s.r[0x4B0] = 4; s.r[0x507:0x509] = b"\x33\x20"; s.r[0x50A:0x50D] = bytes(ver)
        s.board = board; s.bad = bad_writes
    def close(s): pass
    def read(s, a, n): assert n <= 32; return bytes(s.r[a:a+n])
    def write(s, a, d):
        assert len(d) <= 32; s.r[a:a+len(d)] = d
        if a == c.RC_CMD: s.run(d[0] & 0x7F)
    def run(s, k):
        ln, off = struct.unpack("<II", s.r[0x4B8:0x4C0]); rc = 0; D = 0x4C0
        if k == 1: s.on = bytes(s.r[D:D+5]) == b"PRIUS"; rc = 0 if s.on else 1
        elif not s.on: rc = 4
        elif k == 2: s.on = False
        elif k == 0x31: s.r[D:D+ln] = struct.pack(">H", s.board) + bytes(ln-2)
        elif k == 0x30: s.r[D:D+ln] = s.flash[off:off+ln]
        elif k == 0x14: assert s.r[D:D+2] == b"\xff\xff"; s.flash[:] = b"\xff"*len(s.flash); s.erases += 1
        elif k == 0x20:
            for i in range(ln): s.flash[off+i] &= s.r[D+i]
            if s.bad: s.bad -= 1; s.flash[off] ^= 1
        elif k == 0x11: s.r[D:D+4] = struct.pack("<I", sum(s.flash[off:off+ln]))
        elif k == 0x21: assert off == 0x2000FC; s.resets += 1
        else: rc = 2
        s.r[c.RC_CMD] = k; s.r[c.RC_CMD+1] = rc

c.Hub.settle = 0; c.pause_fwupd = lambda: None
old = bytearray(FW + b"\xff"*(65536-len(FW))); old[0x5000] ^= 0x55; old = bytes(old)
def run(fake, *args):
    c.glob.glob = lambda p: ["/dev/drm_dp_aux0"]
    c.find_hubs = lambda: [c.Hub(fake, "fake")]
    return c.main(list(args))
with tempfile.TemporaryDirectory() as t:
    f = FakeAux(old, (3,12,5)); assert run(f, "info") == 0 and f.flash == old and not f.erases
    assert run(f, "backup", t) == 0; bak = os.path.join(t, os.listdir(t)[0]); assert open(bak,"rb").read() == old
    assert run(f, "flash", sys.argv[1], bak) == 0
    assert f.flash[:len(FW)] == FW and f.resets == 1
    assert run(f, "restore", bak) == 0 and f.flash == old
    g = FakeAux(old, (3,12,5), bad_writes=1); assert run(g,"flash",sys.argv[1],bak)==0 and g.erases==2 and g.flash[:len(FW)]==FW
    h = FakeAux(old, (3,12,5), bad_writes=3*2044); assert run(h,"flash",sys.argv[1],bak)==1 and h.flash==old and h.resets==0
    i = FakeAux(old, (3,12,5), board=0x0254); assert run(i,"flash",sys.argv[1],bak)==1 and not i.erases
    j = FakeAux(old, (3,13,5)); assert run(j,"flash",sys.argv[1],bak)==0 and not j.erases
    o = bytearray(old); o[9]^=1; k = FakeAux(o, (3,12,5)); assert run(k,"flash",sys.argv[1],bak)==1 and not k.erases
    m = FakeAux(old,(3,12,5)); assert run(m,"flash",bak,bak)==1 and not m.erases
    q = FakeAux(b"\xff"*65536, (0,0,0), board=0); assert run(q,"flash",sys.argv[1],bak)==1 and not q.erases
    assert run(q,"restore",bak)==0 and q.flash==old
    w = FakeAux(old,(3,12,5),board=0x0254); assert run(w,"restore",bak)==1 and not w.erases
    v = FakeAux(old,(3,12,5),bad_writes=10**9); assert run(v,"flash",sys.argv[1],bak)==1 and v.resets==0
print("ALLE TESTS OK")
