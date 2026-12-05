// Parsing and formatting of Linux cpuset list syntax, for example "0-3,8,10-11".

export function parseCpuSet(value) {
  if (value === undefined || value === null || value === '') {
    return [];
  }
  if (Array.isArray(value)) {
    return [...new Set(value.map((id) => Number(id)))].sort((a, b) => a - b);
  }
  if (typeof value === 'number') {
    return [value];
  }
  if (typeof value !== 'string') {
    throw new TypeError(`Unsupported cpuset value: ${String(value)}`);
  }
  const cpus = [];
  for (const part of value.split(',')) {
    const token = part.trim();
    if (token === '') {
      continue;
    }
    if (token.includes('-')) {
      const [startRaw, endRaw] = token.split('-');
      const start = Number(startRaw);
      const end = Number(endRaw);
      if (!Number.isInteger(start) || !Number.isInteger(end) || start > end) {
        throw new RangeError(`Invalid cpuset range: ${token}`);
      }
      for (let cpu = start; cpu <= end; cpu += 1) {
        cpus.push(cpu);
      }
    } else {
      const cpu = Number(token);
      if (!Number.isInteger(cpu)) {
        throw new RangeError(`Invalid cpuset id: ${token}`);
      }
      cpus.push(cpu);
    }
  }
  return [...new Set(cpus)].sort((a, b) => a - b);
}

export function formatCpuSet(cpus) {
  const ids = [...new Set(cpus)].sort((a, b) => a - b);
  if (ids.length === 0) {
    return '';
  }
  const ranges = [];
  let rangeStart = ids[0];
  let previous = ids[0];
  for (let index = 1; index <= ids.length; index += 1) {
    const current = ids[index];
    if (current === previous + 1) {
      previous = current;
      continue;
    }
    ranges.push(rangeStart === previous ? String(rangeStart) : `${rangeStart}-${previous}`);
    rangeStart = current;
    previous = current;
  }
  return ranges.join(',');
}

export function intersect(left, right) {
  const rightSet = new Set(parseCpuSet(right));
  return parseCpuSet(left).filter((cpu) => rightSet.has(cpu));
}

export function union(...sets) {
  const merged = new Set();
  for (const set of sets) {
    for (const cpu of parseCpuSet(set)) {
      merged.add(cpu);
    }
  }
  return [...merged].sort((a, b) => a - b);
}

export function difference(left, right) {
  const rightSet = new Set(parseCpuSet(right));
  return parseCpuSet(left).filter((cpu) => !rightSet.has(cpu));
}
