#!/usr/bin/env node
/* 将统一连接页同步到桌面与三个移动端；--check 只校验，不写文件。 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const source = path.join(root, 'shared', 'connect-ui');
const targets = [
  ['desktop', path.join(root, 'desktop', 'dist'), true],
  ['android', path.join(root, 'mobile-android', 'app', 'src', 'main', 'assets', 'connect'), false],
  ['ios', path.join(root, 'mobile-ios', 'Resources', 'connect'), false],
  ['harmony', path.join(root, 'mobile-harmony', 'entry', 'src', 'main', 'resources', 'rawfile', 'connect'), false],
];

function files(directory) {
  const result = new Map();
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      for (const [name, hash] of files(full)) result.set(name, hash);
    } else if (entry.isFile()) {
      result.set(path.relative(directory, full), crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex'));
    }
  }
  return result;
}

function main() {
  const check = process.argv.includes('--check');
  const sourceFiles = files(source);
  let checked = 0;
  for (const [name, target, required] of targets) {
    const mobileRoot = path.join(root, 'mobile-' + name);
    if (!required && !fs.existsSync(mobileRoot)) {
      console.log(`跳过 ${name}：尚未提供 mobile-${name} 工程`);
      continue;
    }
    if (check) {
      if (!fs.existsSync(target)) throw new Error(`${name} 目标不存在：${target}`);
      const targetFiles = files(target);
      for (const [file, hash] of sourceFiles) {
        if (targetFiles.get(file) !== hash) throw new Error(`${name} 资产不一致：${file}`);
      }
      for (const file of targetFiles.keys()) {
        if (!sourceFiles.has(file)) throw new Error(`${name} 存在多余资产：${file}`);
      }
    } else {
      fs.mkdirSync(target, { recursive: true });
      for (const [file, hash] of sourceFiles) {
        const destination = path.join(target, file);
        if (fs.existsSync(destination) && crypto.createHash('sha256').update(fs.readFileSync(destination)).digest('hex') === hash) continue;
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.copyFileSync(path.join(source, file), destination);
      }
      for (const file of files(target).keys()) {
        if (!sourceFiles.has(file)) fs.rmSync(path.join(target, file), { force: true });
      }
    }
    checked += 1;
    console.log(`${check ? '校验通过' : '已同步'} ${name} -> ${path.relative(root, target)}`);
  }
  console.log(`共处理 ${checked} 个目标，${sourceFiles.size} 个共享文件`);
}

try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
