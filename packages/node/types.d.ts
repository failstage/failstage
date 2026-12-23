export interface InstallOptions {
	/** Address of your Failstage server, such as https://failstage.example.com. */
	url: string;
	/** The project key from the script tag. */
	key: string;
	/** Turn this on for staging only. Nothing is changed while it is false. */
	enabled: boolean;
	/** Patterns for readable names in paths, as in the script's data-routes. */
	routes?: Array<string>;
}

/** Call once, before your server starts. Returns a function that undoes it. */
export function install(options: InstallOptions): () => void;
