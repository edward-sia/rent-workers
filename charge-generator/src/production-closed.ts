import { unavailable } from '@rent/database/selection';

export default {
	fetch: unavailable,
	scheduled() {
		throw Error('Maintenance');
	},
};
