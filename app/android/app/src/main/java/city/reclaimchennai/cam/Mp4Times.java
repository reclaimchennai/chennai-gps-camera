package city.reclaimchennai.cam;

import java.io.File;
import java.io.IOException;
import java.io.RandomAccessFile;

/**
 * Clears the creation and modification times in an MP4's header, in place.
 *
 * Settings → "Show the time" off keeps the time of a recording out of
 * everything the file carries. The muxer stamps the moment it finished
 * into the movie header (mvhd) and into every track (tkhd, mdhd); any
 * player or file-info screen shows it. Those fields are set to 0
 * ("not recorded"). Only those bytes are rewritten. Box sizes, offsets
 * and the media itself are untouched, so the file stays exactly as
 * playable as before.
 */
final class Mp4Times {
    private Mp4Times() {}

    /** @return how many header times were cleared */
    static int clear(File f) throws IOException {
        try (RandomAccessFile raf = new RandomAccessFile(f, "rw")) {
            return walk(raf, 0, raf.length(), 0);
        }
    }

    private static int walk(RandomAccessFile raf, long start, long end, int depth) throws IOException {
        int cleared = 0;
        long pos = start;
        while (pos + 8 <= end) {
            raf.seek(pos);
            long size = raf.readInt() & 0xffffffffL;
            int type = raf.readInt();
            int header = 8;
            if (size == 1) {
                if (pos + 16 > end) break;
                size = raf.readLong();
                header = 16;
            } else if (size == 0) {
                size = end - pos; // runs to the end of its parent
            }
            if (size < header || pos + size > end) break; // damaged: leave the rest alone
            long body = pos + header;
            if (type == box("moov") || type == box("trak") || type == box("mdia")) {
                if (depth < 4) cleared += walk(raf, body, pos + size, depth + 1);
            } else if (type == box("mvhd") || type == box("tkhd") || type == box("mdhd")) {
                cleared += zeroTimes(raf, body, pos + size);
            }
            pos += size;
        }
        return cleared;
    }

    /** A full box: version (1 byte), flags (3), then creation and modification time. */
    private static int zeroTimes(RandomAccessFile raf, long body, long end) throws IOException {
        raf.seek(body);
        int version = raf.readUnsignedByte();
        int width = version == 1 ? 8 : 4;
        long times = body + 4;
        if (times + 2L * width > end) return 0;
        raf.seek(times);
        raf.write(new byte[2 * width]);
        return 2;
    }

    private static int box(String fourcc) {
        return (fourcc.charAt(0) << 24) | (fourcc.charAt(1) << 16) | (fourcc.charAt(2) << 8) | fourcc.charAt(3);
    }
}
