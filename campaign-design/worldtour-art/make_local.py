"""World Tour local players: one portrait each, inside a thin brass octagon line (rings/ring_local.png: no star, no seal lozenge, no
ornament) so an ordinary local never reads as one of the Great Eight (ornate ring + star) or a country champion (their country's gold seal).

  python make_local.py it            # every afbeeldingen/World Tour/Europe/Local portraits/<name> locals/<cc>_NN.jpg -> public/campaign/worldtour/locals/<cc>/NN.webp
  python make_local.py es 07         # one portrait
  python make_local.py --champion it sau   # the champion-to-be (27.webp) in the plain local ring, from the champion's raw portrait
  python make_local.py --contact it  # also write processed/locals_<cc>_contact.png to check the cutouts by eye

Cutout, head size and backdrop glow are make_portrait.make, the same as the Great Eight and the champions. A warm backdrop needs the
WT_CUT_SAT env var (see make_portrait.py); the Italian and Spanish sets are neutral grey.
"""
import os, sys, math
import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageChops

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
SRC_DIR = os.path.join(ROOT, 'afbeeldingen', 'World Tour', 'Europe', 'Local portraits')
OUT_DIR = os.environ.get('WT_LOCALS_OUT') or os.path.join(ROOT, 'public', 'campaign', 'worldtour', 'locals')
RING_PATH = os.path.join(HERE, 'rings', 'ring_local.png')
FOLDERS = {'it': 'italy locals', 'es': 'spain locals', 'be': 'belgium locals', 'dk': 'denmark locals', 'nl': 'netherlands locals', 'de': 'germany locals', 'gb': 'great britain locals', 'fr': 'france locals', 'pt': 'portugal locals', 'pl': 'poland locals'}
# Asia: one folder per country under Asia/local portraits; file names vary (sau_01.jpg, SAU-25.png, ind_03.png), so find them by number.
ASIA_SRC = os.path.join(ROOT, 'afbeeldingen', 'World Tour', 'Asia', 'local portraits')
ASIA_FOLDERS = {'sau': 'Saudi arabia', 'ind': 'India', 'tha': 'Thailand', 'vnm': 'Vietnam', 'phl': 'phillipines', 'idn': 'Indonesia', 'twn': 'Taiwan', 'chn': 'China', 'kor': 'Korea', 'jpn': 'japan'}
OUT_PX = 384
sys.path.insert(0, HERE)
import make_portrait as mp
S = mp.S


def build_ring():
    """A single thin brass octagon line and nothing else: transparent outside, transparent window (the portrait fills the octagon)."""
    outer = mp.mask_of(mp.octagon(504))
    window = mp.mask_of(mp.octagon(488))
    ring = ImageChops.subtract(outer, window)
    brass = mp.gradient(mp.BRASS)
    img = Image.new('RGBA', (S, S), (0, 0, 0, 0)); img.paste(brass, (0, 0), ring)
    os.makedirs(os.path.dirname(RING_PATH), exist_ok=True)
    img.save(RING_PATH)
    return RING_PATH


def cutout_model(img):
    """Backdrop removal that models the backdrop instead of guessing a brightness band. The default make_portrait.cutout treats any
    low-saturation mid-grey pixel as backdrop, which eats grey and white hair and beards (holes in a white beard, bites in white hair) and
    misses backdrop patches that are a little lighter or darker than the band (grey islands beside a head). Here the smooth backdrop (a flat
    grey with a soft gradient) is fitted from the picture's top and side strips as a quadratic surface per channel, and a pixel is backdrop
    only if it matches that surface AND is connected to the border."""
    from scipy import ndimage as ndi
    rgb = img.convert('RGB'); a = np.asarray(rgb).astype(np.float32)
    h, w, _ = a.shape
    sm = np.stack([ndi.gaussian_filter(a[..., c], 1.4) for c in range(3)], -1)
    ys, xs = np.mgrid[0:h, 0:w].astype(np.float32); xn, yn = xs / w - .5, ys / h - .5
    A = np.stack([np.ones_like(xn), xn, yn, xn * xn, xn * yn, yn * yn], -1)
    strip = np.zeros((h, w), bool); t = 36
    strip[:t, :] = True                                    # top
    strip[:int(h * .55), :t] = True; strip[:int(h * .55), -t:] = True   # sides, down to where the shoulders start
    use = strip.copy(); model = np.zeros_like(a)
    for _ in range(4):                                     # robust fit: drop what does not agree (hair tips, an ear at the strip)
        M = A[use]; coef = [np.linalg.lstsq(M, sm[..., c][use], rcond=None)[0] for c in range(3)]
        model = np.stack([A @ coef[c] for c in range(3)], -1)
        res = np.abs(sm - model).max(-1)
        use = strip & (res < 14)
    res = np.abs(sm - model).max(-1)
    tol = float(os.environ.get('WT_TOL', '15'))             # tighten (e.g. 9) when a grey garment is close to the backdrop colour
    tol_top = float(os.environ.get('WT_TOL_TOP', tol))      # looser above WT_SPLIT (only hair and backdrop up there): removes the lighter halo beside the head
    split = float(os.environ.get('WT_SPLIT', '0.70'))
    cand = res < np.where(ys < split * h, tol_top, tol)
    cand = ndi.binary_opening(cand, np.ones((3, 3), bool), iterations=2)       # cut thin bridges (single hairs) into the person
    lab, n = ndi.label(cand)
    edge = set(np.unique(np.concatenate([lab[0, :], lab[:, 0], lab[:, -1], lab[-1, :]]))) - {0}
    bgm = np.isin(lab, list(edge))
    if os.environ.get('WT_HOLES'):                          # also clear backdrop shut in by a scarf, curls or a hoop earring
        size = np.bincount(lab.ravel()); size[0] = 0
        bgm |= np.isin(lab, np.nonzero(size > int(os.environ['WT_HOLES']))[0]) & (res < tol * 0.8)
    bg = Image.fromarray(np.where(bgm, 255, 0).astype(np.uint8), 'L').filter(ImageFilter.MaxFilter(3))
    alpha = ImageChops.invert(bg).filter(ImageFilter.GaussianBlur(1.3))
    solid = alpha.point(lambda v: 255 if v > 128 else 0).copy()
    seed = next(((x, y) for y in (int(S * .62), int(S * .7), int(S * .55)) for x in (S // 2, S // 2 - 60, S // 2 + 60) if solid.getpixel((x, y)) == 255), None)
    if seed:                                               # keep only the component that holds the person
        ImageDraw.floodfill(solid, seed, 128)
        keep = Image.fromarray(np.where(np.asarray(solid) == 128, 255, 0).astype(np.uint8), 'L').filter(ImageFilter.MaxFilter(3))
        alpha = ImageChops.multiply(alpha, keep)
    close = int(os.environ.get('WT_CLOSE', '0'))             # optional: fill small concave bites in the outline (a light jacket edge that matched the backdrop)
    if close:
        body = ndi.binary_closing(np.asarray(alpha) > 128, structure=np.ones((3, 3), bool), iterations=close)
        body = ndi.binary_fill_holes(body)
        alpha = ImageChops.lighter(alpha, Image.fromarray(np.where(body, 255, 0).astype(np.uint8), 'L').filter(ImageFilter.GaussianBlur(1.3)))
    out = rgb.convert('RGBA'); out.putalpha(alpha)
    return out


if os.environ.get('WT_CUTOUT') == 'model':
    mp.cutout = cutout_model


def find_src(cc, nn):
    if cc in ASIA_FOLDERS:
        d = os.path.join(ASIA_SRC, ASIA_FOLDERS[cc])
        for f in sorted(os.listdir(d)):
            stem, ext = os.path.splitext(f)
            if ext.lower() in ('.jpg', '.jpeg', '.png', '.webp') and stem.lower().replace('-', '_') == '%s_%s' % (cc, nn):
                return os.path.join(d, f)
        raise FileNotFoundError('%s_%s in %s' % (cc, nn, d))
    return os.path.join(SRC_DIR, FOLDERS[cc], '%s_%s.jpg' % (cc, nn))


def one(cc, nn, ring):
    src = find_src(cc, nn)
    dst_dir = os.path.join(OUT_DIR, cc); os.makedirs(dst_dir, exist_ok=True)
    dst = os.path.join(dst_dir, nn + '.webp')
    mp.make(src, dst, tint='#6b5a40', ring_path=ring)
    im = Image.open(dst).convert('RGBA').resize((OUT_PX, OUT_PX), Image.LANCZOS)
    im.save(dst, quality=88, method=5)
    return dst


def champion_one(cc, ring):
    """The champion-to-be (wt_local_<cc>_27): the champion's own raw portrait inside the plain LOCAL ring, so before the Keeper's Table he looks
    like any other local. The gold seal (public/campaign/worldtour/champions/<cc>.webp) is only shown at table 10, where he is crowned."""
    import make_champion as mc
    src = os.path.join(mc.ASIA_DIR, mc.ASIA_RAW[cc]) if cc in mc.ASIA_RAW else os.path.join(mc.CHAMP_DIR, mc.RAW[cc])
    dst_dir = os.path.join(OUT_DIR, cc); os.makedirs(dst_dir, exist_ok=True)
    dst = os.path.join(dst_dir, '27.webp')
    mp.make(src, dst, tint='#6b5a40', ring_path=ring)
    im = Image.open(dst).convert('RGBA').resize((OUT_PX, OUT_PX), Image.LANCZOS)
    im.save(dst, quality=88, method=5)
    return dst


def main():
    args = sys.argv[1:]
    contact = '--contact' in args
    champ = '--champion' in args       # python make_local.py --champion <cc> [<cc> ...]: only the champion-to-be (27.webp) of each country
    args = [a for a in args if not a.startswith('--')]
    if champ:
        ring = build_ring()
        for c in args:
            print('wrote', champion_one(c, ring))
        return
    cc = args[0]
    ring = build_ring()
    nums = [args[1]] if len(args) > 1 else ['%02d' % i for i in range(1, 27)]
    done = []
    for nn in nums:
        done.append(one(cc, nn, ring)); print('wrote', done[-1])
    if contact and len(done) > 1:
        cols = 7; rows = math.ceil(len(done) / cols); t = 192
        sheet = Image.new('RGB', (cols * t, rows * t), (200, 200, 200))
        for i, p in enumerate(done):
            im = Image.open(p).convert('RGBA').resize((t, t), Image.LANCZOS)
            sheet.paste(im, ((i % cols) * t, (i // cols) * t), im)
        out = os.path.join(HERE, 'processed', 'locals_%s_contact.png' % cc)
        sheet.save(out); print('contact', out)


if __name__ == '__main__':
    main()
