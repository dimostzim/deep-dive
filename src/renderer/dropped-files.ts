// What the window takes from files dropped on it.

/** Reads the paths of the dropped files; a folder or an item that is not a file on disk is refused, with a message. */
export function readDroppedFiles(dataTransfer: DataTransfer): { sourcePaths: string[]; refusal: string | undefined } {
  const pathForFile = window.deepDive?.pathForFile;
  if (pathForFile === undefined) {
    return { sourcePaths: [], refusal: "Open the desktop app to drop files into the project." };
  }
  const sourcePaths: string[] = [];
  const refusals: string[] = [];
  for (const item of dataTransfer.items) {
    const file = item.getAsFile();
    if (file === null) continue;
    const sourcePath = pathForFile(file);
    if (item.webkitGetAsEntry()?.isDirectory) refusals.push(`"${file.name}" is a folder; drop the files inside it.`);
    else if (sourcePath === "") refusals.push(`"${file.name}" is not a file on disk.`);
    else sourcePaths.push(sourcePath);
  }
  return { sourcePaths, refusal: refusals.length === 0 ? undefined : refusals.join(" ") };
}
