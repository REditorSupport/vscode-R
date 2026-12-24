// VS Code can invoke a keybinding command without its configured `args`.
export function withRCommand(run: (code: string) => Promise<void>) {
    return (code: unknown) => {
        if (typeof code === 'string' && code.trim()) {
            return run(code);
        }
    };
}
