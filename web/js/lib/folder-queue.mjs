/** Why a folder project has no merge queue, as the server refuses it and as the
 * settings say it. Landing would run Git for the queue in the owner's own
 * repository, which jobs can write to as well. */
export const FOLDER_QUEUE =
  'The merge queue does not land work of a folder project, because jobs work in this folder too. To use the queue, add the project with a Git address, so that Vespiary works on a clone of its own';
