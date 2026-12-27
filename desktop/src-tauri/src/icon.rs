//! Draws the tray icon: the app's mark with the unread count (teal, top right) and the
//! person's status dot (bottom right, the organogram's colours).

/// The bell shows the same teal for unread.
const BADGE: [u8; 4] = [0x00, 0x80, 0x80, 0xff];
const WHITE: [u8; 4] = [0xff, 0xff, 0xff, 0xff];
const BLACK: [u8; 4] = [0x00, 0x00, 0x00, 0xff];
const GREY: [u8; 4] = [0x9c, 0xa3, 0xaf, 0xff];

/// The icon is drawn at this size; the system scales it down for the tray.
pub const SIZE: i32 = 32;

/// 3 by 5 figures, one row per number, the high bit on the left.
const FIGURES: [[u8; 5]; 11] = [
    [7, 5, 5, 5, 7],
    [2, 6, 2, 2, 7],
    [7, 1, 7, 4, 7],
    [7, 1, 7, 1, 7],
    [5, 5, 7, 1, 1],
    [7, 4, 7, 1, 7],
    [7, 4, 7, 5, 7],
    [7, 1, 1, 1, 1],
    [7, 5, 7, 5, 7],
    [7, 5, 7, 1, 7],
    [0, 2, 7, 2, 0], // +
];

/// `base` is a SIZE by SIZE picture in RGBA. `status` is None while not paired.
pub fn draw(base: &[u8], unread: u32, status: Option<&str>) -> Vec<u8> {
    let mut pixels = base.to_vec();
    if let Some(status) = status {
        dot(&mut pixels, status);
    }
    if unread > 0 {
        badge(&mut pixels, unread);
    }
    pixels
}

fn put(pixels: &mut [u8], x: i32, y: i32, colour: [u8; 4]) {
    if (0..SIZE).contains(&x) && (0..SIZE).contains(&y) {
        let at = ((y * SIZE + x) * 4) as usize;
        pixels[at..at + 4].copy_from_slice(&colour);
    }
}

fn disc(pixels: &mut [u8], centre: i32, radius: i32, colour: [u8; 4]) {
    for y in -radius..=radius {
        for x in -radius..=radius {
            if x * x + y * y <= radius * radius + radius / 2 {
                put(pixels, centre + x, centre + y, colour);
            }
        }
    }
}

fn dot(pixels: &mut [u8], status: &str) {
    let colour = match status {
        "online" => [0x22, 0xc5, 0x5e, 0xff],
        "away" => [0xea, 0xb3, 0x08, 0xff],
        "lunch" => [0x3b, 0x82, 0xf6, 0xff],
        "dnd" => [0xdc, 0x26, 0x26, 0xff],
        _ => GREY,
    };
    let centre = SIZE - 8;
    // A light ring so the dot stands out on the mark.
    disc(pixels, centre, 7, WHITE);
    disc(pixels, centre, 6, colour);
    match status {
        "dnd" => {
            for y in -1..=0 {
                for x in -3..=3 {
                    put(pixels, centre + x, centre + y, WHITE);
                }
            }
        }
        "online" | "away" | "lunch" => {}
        // Offline: an outline with a black centre.
        _ => disc(pixels, centre, 4, BLACK),
    }
}

fn badge(pixels: &mut [u8], unread: u32) {
    let figures: &[usize] = match unread {
        0..=9 => &[unread as usize],
        _ => &[9, 10],
    };
    // Each figure is drawn at twice its size, with a 2 pixel gap.
    let text = figures.len() as i32 * 8 - 2;
    let (width, height) = (text + 8, 16);
    let left = SIZE - width;
    // A light edge, as round the dot: the badge is the same teal as the mark.
    for y in 0..=height {
        for x in -1..width {
            put(pixels, left + x, y, WHITE);
        }
    }
    for y in 0..height {
        for x in 0..width {
            let corner = (x < 2 || x >= width - 2) && (y < 2 || y >= height - 2);
            let rounded = corner && (x == 0 || x == width - 1 || y == 0 || y == height - 1);
            if !rounded {
                put(pixels, left + x, y, BADGE);
            }
        }
    }
    for (i, &figure) in figures.iter().enumerate() {
        for (row, bits) in FIGURES[figure].iter().enumerate() {
            for column in 0..3 {
                if bits & (4 >> column) != 0 {
                    let x = left + 4 + i as i32 * 8 + column * 2;
                    let y = 3 + row as i32 * 2;
                    for (dx, dy) in [(0, 0), (1, 0), (0, 1), (1, 1)] {
                        put(pixels, x + dx, y + dy, WHITE);
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{draw, SIZE};

    fn at(pixels: &[u8], x: i32, y: i32) -> &[u8] {
        let i = ((y * SIZE + x) * 4) as usize;
        &pixels[i..i + 4]
    }

    #[test]
    fn draws_count_and_status_only_when_there_is_something() {
        let base = vec![0; (SIZE * SIZE * 4) as usize];
        assert_eq!(draw(&base, 0, None), base);
        let one = draw(&base, 3, Some("online"));
        assert_eq!(at(&one, 31, 8), [0x00, 0x80, 0x80, 0xff]);
        assert_eq!(at(&one, 24, 20), [0x22, 0xc5, 0x5e, 0xff]);
        // Ten and more all look like "9+".
        assert_eq!(draw(&base, 10, None), draw(&base, 250, None));
        assert_ne!(draw(&base, 9, None), draw(&base, 10, None));
    }
}
