import {createHash} from 'node:crypto'
import {appendFileSync, readFileSync} from 'node:fs'

const index = new URL('./dist/index.html', import.meta.url)
const worker = new URL('./dist/sw.js', import.meta.url)
const version = createHash('sha256').update(readFileSync(index)).digest('hex')
appendFileSync(worker, '\n// App shell build: ' + version + '\n')
