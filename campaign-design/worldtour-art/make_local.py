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
# Africa: one folder per country code under Africa/local portraits (egy_01.jpg ...).
AFRICA_SRC = os.path.join(ROOT, 'afbeeldingen', 'World Tour', 'Africa', 'local portraits')
AFRICA_FOLDERS = {c: c for c in ('egy', 'tun', 'mar', 'dza', 'gha', 'nga', 'uga', 'ken', 'tza', 'zaf')}
# South America: the same layout as Africa (col_01.jpg ...).
SA_SRC = os.path.join(ROOT, 'afbeeldingen', 'World Tour', 'South America', 'local portraits')
SA_FOLDERS = {c: c for c in ('col', 'ven', 'sur', 'bra', 'ecu', 'per', 'bol', 'chl', 'ury', 'arg')}
# North and Middle America: the same layout (tto_01.jpg ...).
NA_SRC = os.path.join(ROOT, 'afbeeldingen', 'World Tour', 'North America', 'local portraits')
NA_FOLDERS = {c: c for c in ('tto', 'pan', 'cri', 'gtm', 'mex', 'dom', 'jam', 'cub', 'can', 'usa')}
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
    capline = float(os.environ.get('WT_CAPLINE', '0'))       # a cap or hat the colour of the backdrop: above this height only a close match counts
    if capline:
        cand &= (ys >= capline * h) | (res < float(os.environ.get('WT_CAP_TOL', '9')))
    cand = ndi.binary_opening(cand, np.ones((3, 3), bool), iterations=2)       # cut thin bridges (single hairs) into the person
    lab, n = ndi.label(cand)
    if os.environ.get('WT_NOBOTTOM'):                       # a grey garment matches the backdrop: never start removing from the bottom or lower sides
        low = int(h * .72); edge = set(np.unique(np.concatenate([lab[0, :], lab[:low, 0], lab[:low, -1]]))) - {0}
    else:
        edge = set(np.unique(np.concatenate([lab[0, :], lab[:, 0], lab[:, -1], lab[-1, :]]))) - {0}
    bgm = np.isin(lab, list(edge))
    if os.environ.get('WT_HOLES'):                          # also clear backdrop shut in by a scarf, curls or a hoop earring
        size = np.bincount(lab.ravel()); size[0] = 0
        bgm |= np.isin(lab, np.nonzero(size > int(os.environ['WT_HOLES']))[0]) & (res < tol * 0.8)
    peel = float(os.environ.get('WT_PEEL', '0'))             # soft grey haze beside dark hair: grow the backdrop into low-colour pixels within this brightness
    if peel:                                                 # of it, above WT_PEEL_SPLIT. Dark hair and skin stop it. NOT for grey or white hair.
        chroma = sm.max(-1) - sm.min(-1)
        soft = ((chroma < (model.max(-1) - model.min(-1)) + float(os.environ.get('WT_PEEL_CHROMA', '16')))
                & (np.abs(sm.mean(-1) - model.mean(-1)) < peel) & (ys < float(os.environ.get('WT_PEEL_SPLIT', '0.82')) * h))
        bgm = ndi.binary_dilation(bgm, iterations=-1, mask=soft | bgm)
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
    body_from = float(os.environ.get('WT_BODY', '0'))        # optional: below this height the shoulders are solid (their convex hull), for grey clothes
    if body_from:
        from scipy.spatial import ConvexHull
        ys_, xs_ = np.nonzero(np.asarray(alpha) > 128)
        low_ = ys_ > body_from * h
        pts = np.stack([xs_[low_], ys_[low_]], 1)
        pts = np.concatenate([pts, [[pts[:, 0].min(), h - 1], [pts[:, 0].max(), h - 1]]])   # a bite at the bottom edge is closed too
        hull = Image.new('L', (w, h), 0)
        ImageDraw.Draw(hull).polygon([(int(x), int(y)) for x, y in pts[ConvexHull(pts).vertices]], fill=255)
        alpha = ImageChops.lighter(alpha, hull.filter(ImageFilter.GaussianBlur(1.3)))
    out = rgb.convert('RGBA'); out.putalpha(alpha)
    return out


if os.environ.get('WT_CUTOUT') == 'model':
    mp.cutout = cutout_model


def find_src(cc, nn):
    if cc in ASIA_FOLDERS or cc in AFRICA_FOLDERS or cc in SA_FOLDERS or cc in NA_FOLDERS:
        d = (os.path.join(ASIA_SRC, ASIA_FOLDERS[cc]) if cc in ASIA_FOLDERS
             else os.path.join(AFRICA_SRC, AFRICA_FOLDERS[cc]) if cc in AFRICA_FOLDERS
             else os.path.join(NA_SRC, NA_FOLDERS[cc]) if cc in NA_FOLDERS else os.path.join(SA_SRC, SA_FOLDERS[cc]))
        for f in sorted(os.listdir(d)):
            stem, ext = os.path.splitext(f)
            if ext.lower() in ('.jpg', '.jpeg', '.png', '.webp') and stem.lower().replace('-', '_') == '%s_%s' % (cc, nn):
                return os.path.join(d, f)
        raise FileNotFoundError('%s_%s in %s' % (cc, nn, d))
    return os.path.join(SRC_DIR, FOLDERS[cc], '%s_%s.jpg' % (cc, nn))


# Portraits whose default cut showed grey haze beside the hair or bites out of grey clothes: the setting that fixed each, checked by eye,
# so a rerun gives the same picture.
_HAIR = dict(WT_TOL_TOP='26', WT_TOL='15', WT_SPLIT='0.80', WT_HOLES='300')
SETTINGS = {
    'hair': _HAIR,
    'hair2': dict(WT_TOL_TOP='26', WT_TOL='8', WT_SPLIT='0.66', WT_HOLES='300'),
    'hair+body': dict(_HAIR, WT_BODY='0.74'),
    # for clothes much darker or lighter than the grey backdrop, so a wide tolerance cannot reach them
    'wide': dict(WT_TOL_TOP='34', WT_TOL='28', WT_SPLIT='0.80', WT_HOLES='300'),
    'wider': dict(WT_TOL_TOP='44', WT_TOL='36', WT_SPLIT='0.80', WT_HOLES='300'),
    'wide+body': dict(WT_TOL_TOP='34', WT_TOL='28', WT_SPLIT='0.80', WT_HOLES='300', WT_BODY='0.82'),
    'grey': dict(WT_TOL_TOP='26', WT_TOL='9', WT_SPLIT='0.55', WT_NOBOTTOM='1', WT_BODY='0.70'),
    'grey2': dict(WT_TOL_TOP='22', WT_TOL='6', WT_SPLIT='0.50', WT_NOBOTTOM='1', WT_BODY='0.70', WT_CLOSE='7'),
    'scarf': dict(WT_TOL_TOP='9', WT_TOL='6', WT_SPLIT='0.50', WT_NOBOTTOM='1', WT_BODY='0.70', WT_CLOSE='7'),
    # South American champion pictures (27): the settings their gold-seal cut needed
    'sa-champ': dict(WT_TOL_TOP='28', WT_SPLIT='0.75', WT_HOLES='300'),
    'cap': dict(WT_TOL_TOP='30', WT_TOL='15', WT_SPLIT='0.75', WT_CAPLINE='0.36', WT_CAP_TOL='9'),
    'cap2': dict(WT_TOL_TOP='30', WT_TOL='12', WT_SPLIT='0.72', WT_CAPLINE='0.40', WT_CAP_TOL='6', WT_HOLES='300'),
    'cap3': dict(WT_TOL_TOP='36', WT_TOL='15', WT_SPLIT='0.72', WT_CAPLINE='0.42', WT_CAP_TOL='8'),
    'denim': dict(WT_TOL_TOP='28', WT_SPLIT='0.60', WT_TOL='8', WT_HOLES='300'),
    # soft haze beside dark hair, peeled away (WT_PEEL, see cutout_model); '-up' variants stop above the shoulders
    'peel': dict(WT_TOL_TOP='26', WT_TOL='12', WT_SPLIT='0.80', WT_HOLES='300', WT_PEEL='55'),
    'peel-up': dict(WT_TOL_TOP='26', WT_TOL='12', WT_SPLIT='0.80', WT_HOLES='300', WT_PEEL='75', WT_PEEL_CHROMA='20', WT_PEEL_SPLIT='0.64'),
    'peel-up+body': dict(WT_TOL_TOP='26', WT_TOL='12', WT_SPLIT='0.80', WT_HOLES='300', WT_PEEL='75', WT_PEEL_CHROMA='20', WT_PEEL_SPLIT='0.64', WT_BODY='0.74'),
    'peel-warm': dict(WT_TOL_TOP='26', WT_TOL='12', WT_SPLIT='0.80', WT_HOLES='300', WT_PEEL='90', WT_PEEL_CHROMA='32', WT_PEEL_SPLIT='0.64'),
    'grey-peel': dict(WT_TOL_TOP='26', WT_TOL='9', WT_SPLIT='0.55', WT_NOBOTTOM='1', WT_BODY='0.70', WT_PEEL='75', WT_PEEL_CHROMA='20', WT_PEEL_SPLIT='0.60'),
    'grey-wide': dict(WT_TOL_TOP='26', WT_TOL='9', WT_SPLIT='0.55', WT_NOBOTTOM='1', WT_BODY='0.70'),
    'nobottom': dict(WT_TOL_TOP='26', WT_TOL='15', WT_SPLIT='0.80', WT_NOBOTTOM='1'),
    # shoulders kept solid for a grey shirt under a bald head; 'white' trims haze round white hair without peeling it
    'solid': dict(WT_BODY='0.66', WT_NOBOTTOM='1'),
    'white': dict(WT_TOL_TOP='28', WT_TOL='12', WT_SPLIT='0.66', WT_HOLES='300'),
}
TUNED = {
    'chl': {'02': 'peel', '04': 'peel', '08': 'peel', '10': 'peel-up', '14': 'peel-up', '16': 'peel-up', '18': 'peel-up', '19': 'grey-wide', '20': 'peel-up+body',
            '21': 'peel-up', '24': 'peel-up', '25': 'peel-up'},
    'ury': {'02': 'grey-peel', '04': 'peel-up', '06': 'peel-warm', '08': 'peel', '12': 'peel-up', '16': 'peel-up', '18': 'peel-up', '20': 'peel-up',
            '22': 'grey-wide', '23': 'nobottom', '26': 'peel-up'},
    'arg': {'01': 'peel-up', '02': 'peel-up', '04': 'peel-up', '07': 'grey-wide', '08': 'peel', '12': 'peel-up', '14': 'peel-up', '17': 'grey-wide',
            '18': 'peel-up', '21': 'grey-wide', '25': 'grey-wide', '26': 'peel-warm'},
    'col': {'02': 'wide', '04': 'wide', '07': 'wide', '08': 'wide', '10': 'wider', '18': 'hair', '22': 'wide', '26': 'hair+body', '27': 'sa-champ'},
    'ven': {'02': 'wide+body', '04': 'wide', '08': 'grey', '14': 'wide', '16': 'hair', '22': 'cap'},
    'sur': {'12': 'hair', '21': 'grey', '24': 'wide', '27': 'sa-champ'},
    'bra': {'11': 'grey', '16': 'hair+body', '24': 'wide+body', '27': 'denim'},
    'ecu': {'08': 'cap2', '13': 'grey', '27': 'sa-champ'},
    'per': {'02': 'wide', '13': 'wide', '14': 'hair', '24': 'wide+body', '27': 'sa-champ'},
    'bol': {'04': 'wide'},
    'egy': {'08': 'hair', '16': 'hair', '23': 'hair'},
    'tun': {'02': 'hair2', '08': 'hair', '22': 'hair', '24': 'hair+body', '27': 'hair'},
    'mar': {'04': 'hair', '08': 'scarf', '10': 'hair', '15': 'grey', '24': 'hair'},
    'dza': {'02': 'hair', '16': 'grey', '18': 'hair', '19': 'hair', '27': 'hair'},
    'nga': {'08': 'grey2', '10': 'hair', '11': 'grey'},
    'zaf': {'05': 'grey', '08': 'hair', '11': 'grey', '12': 'wide', '14': 'wider', '18': 'wide', '19': 'hair2', '24': 'wide+body'},
    'tto': {'02': 'peel', '04': 'peel-up', '08': 'peel-up', '09': 'solid', '11': 'grey-wide', '16': 'peel-up', '24': 'peel-warm', '26': 'peel-up', '27': 'peel-warm'},
    'pan': {'06': 'grey-peel', '15': 'grey-wide', '16': 'peel-warm', '22': 'peel-up', '24': 'peel-up'},
    'cri': {'02': 'peel-up', '06': 'peel-up', '08': 'peel-up', '10': 'peel-up', '14': 'white', '16': 'peel', '22': 'peel-up', '24': 'peel', '26': 'peel-up'},
    'gtm': {'06': 'peel-up', '12': 'peel-warm', '13': 'peel-up', '16': 'peel-up', '18': 'peel-warm', '22': 'peel-up'},
    'mex': {'04': 'peel-up', '07': 'grey-wide', '08': 'peel-warm', '10': 'peel-warm', '12': 'peel-up', '16': 'grey-wide', '22': 'peel-up', '24': 'peel-up'},
}


def make_tuned(cc, nn, src, dst, ring):
    tuned = SETTINGS.get(TUNED.get(cc, {}).get(nn), {})
    before = {k: os.environ.get(k) for k in tuned}
    os.environ.update(tuned)
    try:
        mp.make(src, dst, tint='#6b5a40', ring_path=ring)
    finally:
        for k, v in before.items():
            os.environ.pop(k, None) if v is None else os.environ.__setitem__(k, v)


def one(cc, nn, ring):
    src = find_src(cc, nn)
    dst_dir = os.path.join(OUT_DIR, cc); os.makedirs(dst_dir, exist_ok=True)
    dst = os.path.join(dst_dir, nn + '.webp')
    make_tuned(cc, nn, src, dst, ring)
    im = Image.open(dst).convert('RGBA').resize((OUT_PX, OUT_PX), Image.LANCZOS)
    im.save(dst, quality=88, method=5)
    return dst


def champion_one(cc, ring):
    """The champion-to-be (wt_local_<cc>_27): the champion's own raw portrait inside the plain LOCAL ring, so before the Keeper's Table he looks
    like any other local. The gold seal (public/campaign/worldtour/champions/<cc>.webp) is only shown at table 10, where he is crowned."""
    import make_champion as mc
    src = os.path.join(*mc.THIN_RAW[cc]) if cc in mc.THIN_RAW else os.path.join(mc.CHAMP_DIR, mc.RAW[cc])
    dst_dir = os.path.join(OUT_DIR, cc); os.makedirs(dst_dir, exist_ok=True)
    dst = os.path.join(dst_dir, '27.webp')
    make_tuned(cc, '27', src, dst, ring)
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
