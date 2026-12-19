const fs = require("fs");
let s = fs.readFileSync(process.argv[2], "utf8");
const hook = 'if (process.env.JUDGE_DUMP && (o.ev === "prompt" || o.ev === "stdin-raw")) try { fs.appendFileSync(process.env.JUDGE_DUMP, [JSON.stringify(o), ""].join(String.fromCharCode(10))); } catch {} ';
s = s.replace("const log = (o) => {", () => "const log = (o) => { " + hook);
fs.writeFileSync(process.argv[3], s);
