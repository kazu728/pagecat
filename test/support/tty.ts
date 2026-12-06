const [columns, rows] = process.env.PAGECAT_TTY!.split("x").map(Number);
Object.assign(process.stdin, { isTTY: true, setRawMode: () => process.stdin });
Object.assign(process.stdout, { isTTY: true, columns, rows });
