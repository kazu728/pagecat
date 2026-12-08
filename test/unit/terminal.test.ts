import assert from "node:assert/strict";
import { afterEach, describe, mock, test } from "node:test";
import { FakeTerminal } from "../support/fake-terminal.ts";
import { HERDR_FILE_TRANSFER_BYTES, resolveFrameGeometry } from "../../src/geometry.ts";
import {
  backgroundEscape,
  frameEscape,
  marginsEscape,
  placeEscape,
  resizeEscape,
  sanitizeTerminalBlock,
  statusEscape,
  Terminal,
  transmitEscape,
  type Input,
} from "../../src/terminal.ts";
import type { Rgb } from "../../src/png.ts";

const ESC = "\x1b";

const CELL = { cellWpx: 14, cellHpx: 31 };
const G = resolveFrameGeometry({ cols: 104, rows: 33 }, CELL, 2, null);
const WIDE = resolveFrameGeometry({ cols: 209, rows: 65 }, CELL, 2, HERDR_FILE_TRANSFER_BYTES);
const BACKGROUND: Rgb = [13, 17, 23];
const SMALLER = resolveFrameGeometry({ cols: 80, rows: 25 }, CELL, 2, null);

describe("Terminal", () => {
  afterEach(() => {
    mock.timers.reset();
  });

  const QUIT = "quit";

  function terminal() {
    const fake = new FakeTerminal();
    const term = new Terminal("\x03q", fake.stdin, fake.stdout);
    term.enableInput();
    const read: (Input | typeof QUIT)[] = [];
    term.onQuit(() => read.push(QUIT));
    term.onInput((input) => read.push(input));
    return { term, read, written: fake.written, input: (bytes: string | Buffer) => fake.type(bytes) };
  }

  const char = (char: string): Input => ({ type: "char", char });
  const sequence = (final: string, params = ""): Input => ({ type: "sequence", params, final });

  describe("key input", () => {
    test("the quit keys quit, and every other key and mouse report is input, as soon as it is read", () => {
      const t = terminal();
      for (const [input, read] of [
        ["q", QUIT],
        ["\x03", QUIT],
        ["t", char("t")],
        [" ", char(" ")],
        ["\x04", char("\x04")],
        [`${ESC}[B`, sequence("B")],
        [`${ESC}OA`, sequence("A")],
        [`${ESC}[<0;1;2M`, sequence("M", "<0;1;2")],
      ] as const) {
        t.input(input);
        assert.deepEqual(t.read.at(-1), read);
      }
      assert.equal(t.read.length, 8);
    });

    test("keys arriving together in one read are all handled in order", () => {
      const t = terminal();
      t.input(`t ${ESC}[A${ESC}OB`);
      assert.deepEqual(t.read, [char("t"), char(" "), sequence("A"), sequence("B")]);
    });

    test("a sequence split across reads is reassembled", () => {
      const t = terminal();
      for (const chunk of [ESC, "[", "B"]) t.input(chunk);
      assert.deepEqual(t.read, [sequence("B")]);
    });

    test("characters are read whole, also when their bytes arrive in separate reads", () => {
      const t = terminal();
      for (const byte of Buffer.from(`é${ESC}[Aあ😀`)) t.input(Buffer.of(byte));
      assert.deepEqual(t.read, [char("é"), sequence("A"), char("あ"), char("😀")]);
    });

    test("a lone ESC does not swallow the next key", () => {
      const t = terminal();
      t.input(`${ESC} `);
      assert.deepEqual(t.read, [char(" ")]);
    });

    test("Ctrl-C inside a malformed CSI still quits", () => {
      const t = terminal();
      t.input(`${ESC}[3\x03`);
      assert.deepEqual(t.read.at(-1), QUIT);
    });

    test("terminal replies and string payloads never fire keys", () => {
      const t = terminal();
      t.input(`${ESC}_Gi=31;quit-gG${ESC}\\${ESC}]0;gG\x07${ESC}[6;31;14t${ESC}[?62;cq`);
      assert.deepEqual(t.read, [QUIT]);
      t.input(`${ESC}Pq${ESC}\\${ESC}[6;31;14tq`);
      assert.deepEqual(t.read, [QUIT, QUIT]);
    });

    test("an unterminated sequence is dropped once it grows too long or goes quiet", () => {
      mock.timers.enable({ apis: ["setTimeout"] });
      const long = terminal();
      long.input(`${ESC}_Gstuck`);
      long.input("x".repeat(300));
      long.input("q");
      assert.deepEqual(long.read, [QUIT]);

      const quiet = terminal();
      quiet.input(`${ESC}_Gstuck`);
      quiet.input("q");
      assert.deepEqual(quiet.read, []);
      mock.timers.tick(200);
      quiet.input("q");
      assert.deepEqual(quiet.read, [QUIT]);
    });
  });

  describe("queryCellSize", () => {
    test("accepts only whole-pixel cell sizes", async () => {
      const reply = (seq: string) => {
        const t = terminal();
        const size = t.term.queryCellSize(1000);
        assert.deepEqual(t.written, [`${ESC}[16t`]);
        t.input(seq);
        return size;
      };
      assert.deepEqual(await reply(`${ESC}[6;31;14t`), { cellHpx: 31, cellWpx: 14 });
      assert.equal(await reply(`${ESC}[6;20;0.4t`), null);
      assert.equal(await reply(`${ESC}[6;20.5;10t`), null);
    });
  });

  describe("queryKittyGraphics", () => {
    test("supported only when a graphics reply precedes the Primary DA", async () => {
      const probe = (seq: string | null) => {
        const t = terminal();
        const supported = t.term.queryKittyGraphics(seq === null ? 20 : 1000);
        assert.match(t.written.join(""), /^\x1b_G[^;]*\ba=q\b[^;]*;[^\x1b]*\x1b\\\x1b\[c$/);
        if (seq !== null) t.input(seq);
        return supported;
      };
      assert.equal(await probe(`${ESC}_Gi=31;OK${ESC}\\${ESC}[?62;c`), true);
      assert.equal(await probe(`${ESC}[?62;c`), false);
      assert.equal(await probe(null), false);
    });
  });

  describe("round trip", () => {
    test("ends when the terminal answers a cursor report, which is no input; an answer nobody waits for is", async () => {
      const t = terminal();
      let done = false;
      const trip = t.term.roundTrip().then(() => (done = true));
      assert.equal(t.written.at(-1), `${ESC}[6n`);
      await Promise.resolve();
      assert.equal(done, false);
      t.input(`${ESC}[12;1R`);
      await trip;
      assert.deepEqual(t.read, []);
      t.input(`${ESC}[12;1R`);
      assert.deepEqual(t.read, [sequence("R", "12;1")]);
    });

    test("ends after a second without an answer", async () => {
      mock.timers.enable({ apis: ["setTimeout"] });
      const t = terminal();
      const trip = t.term.roundTrip();
      mock.timers.tick(1000);
      await trip;
    });
  });

  describe("alternate screen", () => {
    test("enters with mouse reports in pixels and a full clear, and restore undoes it and lets go of every image", () => {
      const { term, written } = terminal();
      term.restore();
      assert.deepEqual(written, []);
      term.enterAltScreen();
      assert.equal(written.join(""), `${ESC}[?1049h${ESC}[?1003h${ESC}[?1006h${ESC}[?1016h${ESC}[?25l${ESC}[2J`);
      written.length = 0;
      term.restore();
      const images = `${ESC}_Ga=d,d=A${ESC}\\${ESC}_Ga=d,d=R,x=1,y=4294967295${ESC}\\`;
      assert.equal(written.join(""), `${images}${ESC}[?25h${ESC}[?1016l${ESC}[?1006l${ESC}[?1003l${ESC}[?1049l`);
    });
  });

  describe("sanitizeTerminalBlock", () => {
    test("keeps newlines and tabs but neutralizes other control characters", () => {
      assert.equal(sanitizeTerminalBlock(`Error: ${ESC}[31mx\n  at f\t(a.ts)\r`), "Error: ?[31mx\n  at f\t(a.ts)?");
      assert.equal(sanitizeTerminalBlock("café❤️.md"), "café❤️.md");
    });
  });
});

const PROTOCOL_CHUNK_LIMIT = 4096;

function commands(escape: string): { keys: Record<string, string>; payload: string }[] {
  return [...escape.matchAll(/\x1b_G([^;\x1b]*)(?:;([^\x1b]*))?\x1b\\/g)].map((m) => ({
    keys: Object.fromEntries(m[1]!.split(",").map((kv) => kv.split("="))),
    payload: m[2] ?? "",
  }));
}

describe("frameEscape", () => {
  test("splits a PNG into chunks the terminal reassembles into one fixed image, shown without moving the cursor", () => {
    const png = "A".repeat(PROTOCOL_CHUNK_LIMIT * 2) + "B".repeat(10);
    const chunks = commands(frameEscape(png, G, null));
    assert.equal(chunks.map((c) => c.payload).join(""), png);
    assert.equal(chunks.every((c) => c.payload.length <= PROTOCOL_CHUNK_LIMIT), true);
    assert.deepEqual(chunks.map((c) => c.keys), [
      { a: "T", f: "100", t: "d", i: "1", p: "1", C: "1", q: "2", m: "1" },
      { m: "1" },
      { m: "0" },
    ]);
  });

  test("draws at the top, in one synchronized update", () => {
    const frame = frameEscape("Zm9v", G, null);
    assert.ok(frame.startsWith(`${ESC}[?2026h${ESC}[1;1H${ESC}_G`));
    assert.ok(frame.endsWith(`m=0;Zm9v${ESC}\\${ESC}[?2026l`));
  });

  test("paints the margins in the same update, then draws between them", () => {
    const frame = frameEscape("Zm9v", WIDE, BACKGROUND);
    assert.ok(frame.startsWith(`${ESC}[?2026h${marginsEscape(WIDE, BACKGROUND)}${ESC}[1;30H${ESC}_G`));
  });
});

function painted(escape: string, { cols, rows }: { cols: number; rows: number }): string[] {
  const picture = Array.from({ length: rows }, () => Array<string>(cols).fill("."));
  for (const [, row, col, blank] of escape.matchAll(/\x1b\[(\d+);(\d+)H( +)/g)) picture[Number(row) - 1]!.fill("#", Number(col) - 1, Number(col) - 1 + blank!.length);
  return picture.map((line) => line.join(""));
}

describe("marginsEscape", () => {
  test("paints the cells beside and below the image, and neither the image nor the status line", () => {
    const screen = { cols: 9, rows: 4 };
    const g = resolveFrameGeometry(screen, CELL, 2, 4 * (4 * 14) * (2 * 31));
    assert.deepEqual(painted(marginsEscape(g, BACKGROUND), screen), ["##....###", "##....###", "#########", "........."]);
  });

  test("has the color of the page and leaves the terminal's own color behind", () => {
    const escape = marginsEscape(WIDE, BACKGROUND);
    assert.ok(escape.startsWith(`${ESC}[48;2;13;17;23m`));
    assert.ok(escape.endsWith(`${ESC}[0m`));
  });

  test("is empty when there is no color", () => {
    assert.equal(marginsEscape(WIDE, null), "");
  });
});

describe("backgroundEscape", () => {
  test("paints every cell above the status line in the page's color", () => {
    const screen = { cols: 9, rows: 4 };
    const g = resolveFrameGeometry(screen, CELL, 2, 4 * (4 * 14) * (2 * 31));
    const escape = backgroundEscape(g, BACKGROUND);
    assert.deepEqual(painted(escape, screen), ["#########", "#########", "#########", "........."]);
    assert.ok(escape.startsWith(`${ESC}[48;2;13;17;23m`) && escape.endsWith(`${ESC}[0m`));
  });
});

describe("transmitEscape", () => {
  test("stores compressed pixels under an id in chunks, without showing them", () => {
    const payload = "A".repeat(PROTOCOL_CHUNK_LIMIT) + "B".repeat(10);
    const chunks = commands(transmitEscape(7, 30, 20, 3, payload));
    assert.equal(chunks.map((c) => c.payload).join(""), payload);
    assert.deepEqual(chunks.map((c) => c.keys), [{ a: "t", f: "24", s: "30", v: "20", o: "z", t: "d", i: "7", q: "2", m: "1" }, { m: "0" }]);
    assert.equal(commands(transmitEscape(8, 1, 1, 4, "AAAA"))[0]!.keys.f, "32");
  });
});

describe("placeEscape", () => {
  test("shows a part of an image from a cell, offset in pixels and stacked by z, without moving the cursor", () => {
    const placement = { id: 7, source: { x: 0, y: 5, width: 30, height: 10 }, col: 2, row: 3, offsetX: 1, offsetY: 6, z: 1 };
    assert.equal(placeEscape(placement), `${ESC}[4;3H${ESC}_Ga=p,i=7,p=1,x=0,y=5,w=30,h=10,X=1,Y=6,z=1,C=1,q=2${ESC}\\`);
  });
});

describe("statusEscape", () => {
  test("fills the last row with the file name and notice, cut to the width and with control characters defused", () => {
    const escape = statusEscape(SMALLER, "page.html  blocked https://example.com/\x1b[31m\u009b2J", "Ctrl-C:quit");
    assert.equal(escape.startsWith(`${ESC}[25;1H${ESC}[7m`), true);
    const line = escape.slice(`${ESC}[25;1H${ESC}[7m`.length, -`${ESC}[0m`.length);
    assert.equal(line.length, 80);
    assert.ok(line.startsWith("page.html  blocked https://example.com/?[31m?2J"));
    assert.ok(line.endsWith("Ctrl-C:quit"));
    const narrow = statusEscape(resolveFrameGeometry({ cols: 12, rows: 5 }, CELL, 2, null), "a-long-file-name.html", "Ctrl-C:quit");
    assert.ok(narrow.includes(`${ESC}[7ma-long-file-${ESC}[0m`));
  });
});

describe("resizeEscape", () => {
  test("keeps the image when its size holds, clearing only below it; otherwise clears it too", () => {
    assert.equal(resizeEscape(G, true, null), `${ESC}[33;1H${ESC}[J`);
    assert.equal(resizeEscape(WIDE, true, BACKGROUND), `${ESC}[65;1H${ESC}[J${marginsEscape(WIDE, BACKGROUND)}`);
    assert.equal(resizeEscape(WIDE, false, BACKGROUND), `${ESC}[2J`);
  });
});
