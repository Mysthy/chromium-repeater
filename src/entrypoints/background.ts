import { defineBackground } from 'wxt/utils/define-background';
import { startBackground } from '../background';

export default defineBackground(() => {
  // Listeners must be registered synchronously; startBackground does that and defers work to its init promise.
  startBackground();
});
