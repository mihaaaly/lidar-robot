"""One-shot, bounded scan matching for the small saved indoor grids.

Return an AMCL seed in the map frame. Do not silently use (0,0,0) on a
missing, unrelated or ambiguous map. No ROS publisher or motor interface.
"""
import math


def match_scan(grid, scan, static, check=lambda: None):
    import numpy as np

    if not grid or not scan or not static:
        raise ValueError('missing localization data')
    info = grid['info']
    origin, res = info['origin'], info['resolution']
    if not 0.01 <= res <= 0.2 or abs(origin['orientation']['z']) > 1e-5:
        raise ValueError('unsupported grid geometry')
    laser = next(t['transform'] for t in static['transforms']
                 if t['header']['frame_id'] == 'base_link' and t['child_frame_id'] == scan['header']['frame_id'])
    rot, offset = laser['rotation'], laser['translation']
    ranges = np.asarray(scan['ranges'], dtype=float)
    valid = np.isfinite(ranges) & (ranges >= max(0.10, scan['range_min'])) & (ranges <= scan['range_max'])
    bearings = scan['angle_min'] + np.flatnonzero(valid) * scan['angle_increment']
    bearings += 2 * math.atan2(rot['z'], rot['w'])
    points = (ranges[valid] * np.exp(1j * bearings) + complex(offset['x'], offset['y'])) / res
    if len(points) < 36:
        raise ValueError('too few laser returns')
    cells = np.asarray(grid['data']).reshape(info['height'], info['width'])
    h, w = cells.shape
    occupied = cells >= 65
    if occupied.sum() < 12:
        raise ValueError('not enough mapped walls')
    # Approximate a likelihood field by expanding the occupied cells. The
    # finer field below distinguishes two poses within a coarse search bin.
    def field(sigma):
        score = occupied.astype(np.float32)
        for step in range(1, min(10, math.ceil(2.5 * sigma)) + 1):
            padded = np.pad(score, 1)
            near = np.maximum.reduce([padded[y:y+h, x:x+w] for x in range(3) for y in range(3)])
            score = np.maximum(score, np.minimum(near, math.exp(-0.5 * (step / sigma)**2)))
        return score

    def sample(image, x, y):
        inside = (x >= 0) & (y >= 0) & (x < w) & (y < h)
        return image[y.clip(0, h-1), x.clip(0, w-1)] * inside

    def evaluate(x, y, angle, hits, image):
        p = hits[None, :] * np.exp(1j * angle[:, None])
        xx = x[:, None] + p.real
        yy = y[:, None] + p.imag
        quality = sample(image, np.rint(xx).astype(int), np.rint(yy).astype(int)).mean(axis=1)
        # A wall behind a nearer obstacle is not evidence for this pose.
        for f in (0.35, 0.65, 0.85):
            blocked = sample(occupied, np.rint(x[:, None] + f*p.real).astype(int),
                             np.rint(y[:, None] + f*p.imag).astype(int))
            quality -= 0.45 * blocked.mean(axis=1)
        return np.where(sample(cells == 0, x, y), quality, -1)

    step = max(1, round(0.10 / res), math.ceil(math.sqrt(cells.size / 4000)))
    y, x = np.where(cells[::step, ::step] == 0)
    x, y = x*step, y*step
    if not len(x):
        raise ValueError('no free starting cell')
    image = field(0.09 / res)
    coarse = points[::max(1, len(points)//64)]
    candidates = []
    for deg in range(-180, 180, 6):
        check()
        angle = math.radians(deg)
        scores = evaluate(x, y, np.full(len(x), angle), coarse, image)
        for i in np.argsort(scores)[-4:]:
            candidates.append((scores[i], x[i], y[i], angle))

    def distinct(a, b):
        return math.hypot(a[1]-b[1], a[2]-b[2])*res > 0.24 or math.cos(a[3]-b[3]) < 0.94

    image = field(0.045 / res)
    fine = points[::max(1, len(points)//160)]
    seeds, results = [], []
    for candidate in sorted(candidates, reverse=True):
        if not all(distinct(candidate, other) for other in seeds):
            continue
        check()
        seeds.append(candidate)
        _, cx, cy, angle = candidate
        radius = min(step, 5)
        dx, dy, da = np.mgrid[-radius:radius+1, -radius:radius+1, -6:7].reshape(3, -1)
        xs, ys, angles = cx+dx, cy+dy, angle+np.deg2rad(da)
        scores = evaluate(xs, ys, angles, fine, image)
        i = scores.argmax()
        results.append((scores[i], xs[i], ys[i], angles[i]))
        if len(results) >= 16:
            break
    best = max(results)
    if best[0] < 0.58 or any(distinct(best, alt) and best[0]-alt[0] < 0.05 for alt in results):
        raise ValueError('no unambiguous scan match on selected map')
    _, x, y, yaw = best
    return (origin['position']['x'] + (x+0.5)*res,
            origin['position']['y'] + (y+0.5)*res, math.atan2(math.sin(yaw), math.cos(yaw)))
