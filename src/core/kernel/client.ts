// `orb`, the command a process runs to reach the kernel. It sends its arguments to the socket in
// ORB_SOCK and prints the reply. The kernel does the work, with the rights of that socket's task.

export async function orb(argv: string[]): Promise<never> {
  const path = process.env.ORB_SOCK;
  if (!path) {
    process.stderr.write("orb: no kernel to talk to. orb runs inside an orbit session.\n");
    process.exit(2);
  }
  const reply = await new Promise<string>((resolve, reject) => {
    let text = "";
    Bun.connect({
      unix: path,
      socket: {
        open: (socket) => void socket.write(`${JSON.stringify({ argv, cwd: process.cwd() })}\n`),
        data: (_socket, chunk) => void (text += chunk.toString()),
        close: () => resolve(text),
        error: (_socket, error) => reject(error),
      },
    }).catch(reject);
  }).catch((error) => {
    process.stderr.write(`orb: can't reach the kernel: ${(error as Error).message}\n`);
    process.exit(2);
  });
  let result: { code: number; out: string };
  try {
    result = JSON.parse(reply);
  } catch {
    process.stderr.write("orb: the kernel closed the connection.\n");
    process.exit(2);
  }
  (result.code === 0 ? process.stdout : process.stderr).write(
    result.out.endsWith("\n") ? result.out : `${result.out}\n`,
  );
  process.exit(result.code);
}

// From source, the kernel runs this file as the client.
if (import.meta.main) void orb(process.argv.slice(2));
