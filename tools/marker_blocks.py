"""Lossless 4×4 color/alpha palettes for Marker sheets, including transparent RGB."""
from functools import lru_cache
import gzip
import struct


def color_palette(values):
    palette = sorted(set(values))
    if len(palette) in (3, 4):
        a, b = palette[0], palette[-1]
        mixed = [a, b,
                 bytes((2 * x + y) // 3 for x, y in zip(a, b)),
                 bytes((x + 2 * y) // 3 for x, y in zip(a, b))]
        if all(value in mixed for value in palette):
            return a + b, mixed
    # Four entries denote an interpolated pair in JBP2. Escape literal fours with a duplicate.
    if len(palette) == 4:
        palette.append(palette[-1])
    return b''.join(palette), palette


@lru_cache(maxsize=32768)
def alpha_palette(values):
    if 3 <= len(values) <= 8:
        pairs = [(values[-1], values[0])]
        interior = [v for v in values if 0 < v < 255]
        # With three or more distinct values at least one opacity is strictly between 0 and 255.
        pairs.extend(((interior[0], interior[-1]), (values[0], interior[-1]),
                      (interior[0], values[-1]), (values[0], values[-1])))
        for a, b in pairs:
            steps = 7 if a > b else 5
            ramp = [a, b] + [((steps - i) * a + i * b) // steps for i in range(1, steps)]
            if steps == 5:
                ramp.extend((0, 255))
            if all(value in ramp for value in values):
                return bytes((a, b)), ramp
    # Escape literal eights, as for literal RGB fours.
    if len(values) == 8:
        values += (values[-1],)
    return bytes(values), values


def pack_sheet(image):
    width, height = image.size
    # The first frame starts at (2, 2), after the two-pixel extruded border.
    columns = (width + 5) // 4
    rows = (height + 5) // 4
    stride = columns * 16
    with image.crop((-2, -2, columns * 4 - 2, rows * 4 - 2)) as extended:
        rgba = extended.tobytes()
    counts, colors, alpha, color_indices, alpha_indices = (bytearray() for _ in range(5))

    def encode(values, model, table, indices):
        stored, palette = model
        table.extend(stored)
        bits = (len(palette) - 1).bit_length()
        if bits:
            lookup = {value: i for i, value in enumerate(palette)}
            word = sum(lookup[value] << (bits * i) for i, value in enumerate(values))
            indices.extend(word.to_bytes(2 * bits, 'little'))
        return len(palette) - 1

    for y in range(rows):
        for x in range(columns):
            start = 4 * y * stride + 16 * x
            block = b''.join(rgba[pos:pos + 16] for pos in range(start, start + 4 * stride, stride))
            rgb = [block[i:i+3] for i in range(0, 64, 4)]
            opacities = block[3::4]
            rgb_count = encode(rgb, color_palette(rgb), colors, color_indices)
            alpha_count = encode(opacities, alpha_palette(tuple(sorted(set(opacities)))), alpha, alpha_indices)
            counts.append(rgb_count * 16 + alpha_count)
    header = struct.pack('<4s6I', b'JBP2', width, height, len(colors)//3, len(alpha), len(color_indices), len(alpha_indices))
    return gzip.compress(b''.join((header, counts, colors[::3], colors[1::3], colors[2::3],
                                   alpha, color_indices, alpha_indices)), compresslevel=9, mtime=0)
