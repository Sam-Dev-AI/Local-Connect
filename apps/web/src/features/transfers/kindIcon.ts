import {File, Image, Music, Video} from 'lucide-react'

export function kindIcon(kind?: string) {
  return kind === 'photo' ? Image : kind === 'video' ? Video : kind === 'audio' ? Music : File
}
