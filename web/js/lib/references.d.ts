export interface Reference {
  url: string;
  title: string;
  id?: string;
  roles?: string[];
  path?: string;
  host?: 'github' | 'gitlab' | 'gitea';
  kind?: 'issue' | 'pull' | 'repo' | 'commit';
  key?: string;
  state?: 'open' | 'closed' | 'merged' | null;
  labels?: string[];
  body?: string;
  assignee?: string | null;
}

export interface ReferenceSearch {
  q: string;
  host?: Reference['host'];
  kind?: 'issue' | 'pull' | 'person';
  repo?: string;
  project?: string;
}
