'use strict';

const { ZigBeeDevice } = require('homey-zigbeedriver');
const { BoundCluster, Cluster, CLUSTER } = require('zigbee-clusters');
const SonoffSpecificCluster = require('../../lib/SonoffSpecificCluster');
const SonoffHelpers = require('../../lib/SonoffHelpers');

Cluster.addCluster(SonoffSpecificCluster);

// The device uses 0.5 m detection bands. The first two bands always act as a single zone.
const ZONE_BANDS = {
  detection_zone_1: ['band0', 'band1'],
  detection_zone_2: ['band2'],
  detection_zone_3: ['band3'],
  detection_zone_4: ['band4'],
  detection_zone_5: ['band5'],
  detection_zone_6: ['band6'],
  detection_zone_7: ['band7'],
};

// The outer edge of each zone in metres, which is the range that it adds to the detection area
const ZONE_RANGES = {
  detection_zone_1: 1,
  detection_zone_2: 1.5,
  detection_zone_3: 2,
  detection_zone_4: 2.5,
  detection_zone_5: 3,
  detection_zone_6: 3.5,
  detection_zone_7: 4,
};

const SPATIAL_LEARNING = {
  START: 0x00,
  STARTED: 0x01,
  RESULT: 0x02,
};

const SPATIAL_LEARNING_CONFIRM_TIMEOUT = 4 * 1000;
const SPATIAL_LEARNING_MIN_TIMEOUT = 60 * 1000;
const SPATIAL_LEARNING_MAX_TIMEOUT = 10 * 60 * 1000;
const SPATIAL_LEARNING_PROGRESS_INTERVAL = 2 * 1000;

// The translation keys for the texts shown in spatial_learning_status, keyed by state
const SPATIAL_LEARNING_TEXT = {
  idle: 'spatial_learning.idle',
  learning: 'spatial_learning.learning',
  success: 'spatial_learning.success',
  failed: 'spatial_learning.failed',
};

/**
 * The sensor reports its spatial learning progress as a command towards Homey instead of as a
 * response, so those frames are only delivered to a cluster that is bound to the endpoint.
 */
class SonoffSpecificBoundCluster extends BoundCluster {

  constructor(onSpatialLearning) {
    super();
    this.spatialLearning = onSpatialLearning;
    this.spatialLearningManufacturer = onSpatialLearning;
  }

}

class SensorSNZB06P24 extends ZigBeeDevice {

  async onNodeInit({ zclNode }) {
    this.printNode();

    this.registerCapability('alarm_motion', CLUSTER.OCCUPANCY_SENSING, {
      get: 'occupancy',
      report: 'occupancy',
      reportParser: value => value.occupied,
      getOpts: {
        getOnStart: true,
        getOnOnline: true,
      },
    });

    this.registerCapability('measure_luminance', CLUSTER.ILLUMINANCE_MEASUREMENT, {
      get: 'measuredValue',
      report: 'measuredValue',
      reportParser: value => this.parseIlluminance(value),
      getOpts: {
        getOnStart: true,
        getOnOnline: true,
      },
    });

    await this.initDetectionRange();
    await this.initSpatialLearning(zclNode);

    // Reconfigured on every init, not just the first one: the sensor only sends illuminance on a
    // 12% change, so without the maxInterval heartbeat a stale value can linger indefinitely on
    // devices that were paired before this was configured, or where the configuration failed.
    await SonoffHelpers.configureReporting(this, [
      {
        endpointId: 1,
        cluster: CLUSTER.OCCUPANCY_SENSING,
        attributeName: 'occupancy',
        minInterval: 0,
        maxInterval: 3600,
      },
      {
        endpointId: 1,
        cluster: CLUSTER.ILLUMINANCE_MEASUREMENT,
        attributeName: 'measuredValue',
        minInterval: 10,
        maxInterval: 3600,
        minChange: 500, // Logarithmic scale, equals a change of about 12%
      },
    ]);

    await this.syncSettings(zclNode);
    await this.refreshIlluminance();
  }

  /**
   * Reads the illuminance from the sensor. `getOnStart` only fires while the capability value is
   * still unknown, so this is the only thing that corrects a value that went stale.
   */
  async refreshIlluminance() {
    try {
      const { measuredValue } = await this.zclNode.endpoints[1]
        .clusters[CLUSTER.ILLUMINANCE_MEASUREMENT.NAME].readAttributes(['measuredValue']);
      const lux = this.parseIlluminance(measuredValue);
      this.log(`Illuminance read: ${measuredValue} (${lux} lx)`);
      if (lux !== null) await this.setCapabilityValue('measure_luminance', lux);
    } catch (error) {
      this.error('Could not read the illuminance', error);
    }
  }

  /**
   * Converts the ZCL illuminance value (10000 * log10(lux) + 1) to lux.
   */
  parseIlluminance(measuredValue) {
    if (measuredValue === 0xFFFF) return null; // Invalid measurement
    if (measuredValue === 0) return 0; // Too low to be measured
    return Math.round(10 ** ((measuredValue - 1) / 10000));
  }

  /**
   * Updates the Homey settings with the values that are stored on the device.
   */
  async syncSettings(zclNode) {
    const settings = {};
    const { clusters } = zclNode.endpoints[1];

    try {
      const { pirOccupiedToUnoccupiedDelay: timeout } = await clusters[CLUSTER.OCCUPANCY_SENSING.NAME]
        .readAttributes(['pirOccupiedToUnoccupiedDelay']);
      if (timeout !== undefined) settings.occupancy_timeout = timeout;
    } catch (error) {
      this.error('Could not read the occupancy timeout', error);
    }

    try {
      const values = await clusters[SonoffSpecificCluster.NAME]
        .readAttributes(['occupancy_zone_enable', 'illumination_offset', 'radar_sensitivity']);
      if (values.illumination_offset !== undefined) settings.illumination_offset = values.illumination_offset;
      if (values.radar_sensitivity !== undefined) settings.radar_sensitivity = values.radar_sensitivity;
      if (values.occupancy_zone_enable !== undefined) {
        for (const [zone, bands] of Object.entries(ZONE_BANDS)) {
          settings[zone] = bands.some(band => values.occupancy_zone_enable[band]);
        }
      }
    } catch (error) {
      this.error('Could not read the Sonoff specific settings', error);
    }

    if (Object.keys(settings).length > 0) {
      await this.setSettings(settings).catch(err => this.error('Could not update settings', err));
    }

    this.updateDetectionRange();
  }

  async onSettings({ newSettings, changedKeys }) {
    const sonoffAttributes = {};

    for (const key of ['illumination_offset', 'radar_sensitivity']) {
      if (changedKeys.includes(key)) sonoffAttributes[key] = newSettings[key];
    }

    if (changedKeys.some(key => key in ZONE_BANDS)) {
      sonoffAttributes.occupancy_zone_enable = Object.entries(ZONE_BANDS)
        .filter(([zone]) => newSettings[zone])
        .flatMap(([, bands]) => bands);
    }

    // Errors are not caught, so Homey informs the user and keeps the old settings
    if (changedKeys.includes('occupancy_timeout')) {
      await this.writeSettings(CLUSTER.OCCUPANCY_SENSING, {
        pirOccupiedToUnoccupiedDelay: newSettings.occupancy_timeout,
      });
    }
    if (Object.keys(sonoffAttributes).length > 0) {
      await this.writeSettings(SonoffSpecificCluster, sonoffAttributes);
    }

    if ('occupancy_zone_enable' in sonoffAttributes) this.updateDetectionRange(newSettings);
  }

  async writeSettings(cluster, values) {
    this.log(`Writing to ${cluster.NAME}:`, values);
    const response = await this.zclNode.endpoints[1].clusters[cluster.NAME].writeAttributes(values);

    // The write itself can succeed while the device rejects individual attributes
    const rejected = response && response.attributes
      ? response.attributes.find(({ status }) => status !== 'SUCCESS')
      : undefined;
    if (rejected) throw new Error(`Device rejected the setting: ${rejected.status}`);
  }

  /**
   * Adds the capability to devices that were paired before it existed and shows the current range.
   */
  async initDetectionRange() {
    if (!this.hasCapability('detection_range')) {
      await this.addCapability('detection_range').catch(this.error);
    }

    this.updateDetectionRange();
  }

  /**
   * @returns {Object} The enabled state of every zone, keyed by setting id
   */
  getDetectionZones() {
    const settings = this.getSettings();
    return Object.fromEntries(Object.keys(ZONE_BANDS).map(zone => [zone, settings[zone] === true]));
  }

  isDetectionZoneEnabled(zone) {
    return this.getDetectionZones()[zone] === true;
  }

  /**
   * Sets the capability to the outer edge of the furthest enabled zone.
   */
  updateDetectionRange(zones = this.getDetectionZones()) {
    const ranges = Object.entries(ZONE_RANGES)
      .filter(([zone]) => zones[zone])
      .map(([, range]) => range);
    const range = ranges.length > 0 ? Math.max(...ranges) : 0;

    this.setCapabilityValue('detection_range', range).catch(this.error);
  }

  /**
   * Enables every zone up to the given range and disables the ones beyond it.
   * @param {number} range The range in metres
   */
  async setDetectionRange(range) {
    const zones = Object.fromEntries(Object.entries(ZONE_RANGES)
      .map(([zone, outerEdge]) => [zone, outerEdge <= range]));

    await this.setDetectionZones(zones);
  }

  async setDetectionZoneEnabled(zone, enabled) {
    await this.setDetectionZones({ [zone]: enabled });
  }

  /**
   * Writes the zones to the device and keeps the settings and the capability in sync.
   * @param {Object} changes The zones to change, keyed by setting id
   */
  async setDetectionZones(changes) {
    const zones = { ...this.getDetectionZones(), ...changes };
    const bands = Object.entries(ZONE_BANDS)
      .filter(([zone]) => zones[zone])
      .flatMap(([, zoneBands]) => zoneBands);

    // Errors are not caught, so the Flow card fails instead of reporting a change that did not happen
    await this.writeSettings(SonoffSpecificCluster, { occupancy_zone_enable: bands });

    await this.setSettings(zones).catch(err => this.error('Could not update the zone settings', err));
    this.updateDetectionRange(zones);
  }

  async initSpatialLearning(zclNode) {
    // Devices that were paired before these capabilities were introduced do not have them yet
    for (const capability of ['spatial_learning_state', 'spatial_learning_status']) {
      if (!this.hasCapability(capability)) await this.addCapability(capability).catch(this.error);
    }

    // The result of a run that was interrupted by an app restart will never be received. Setting
    // the state again also fills the status text on devices that only had the state capability.
    const state = this.getCapabilityValue('spatial_learning_state');
    const interrupted = state === null || state === 'learning';
    this.setSpatialLearningState(interrupted ? 'idle' : state);

    this.registerCapabilityListener('button.spatial_learning', () => this.startSpatialLearning());

    zclNode.endpoints[1].bind(
      SonoffSpecificCluster.NAME,
      new SonoffSpecificBoundCluster(payload => this.onSpatialLearning(payload)),
    );
  }

  /**
   * @param {string} state One of the spatial_learning_state values
   * @param {string} [text] The text to show, defaults to the one belonging to the state
   */
  setSpatialLearningState(state, text = this.homey.__(SPATIAL_LEARNING_TEXT[state])) {
    this.setCapabilityValue('spatial_learning_state', state).catch(this.error);
    this.setCapabilityValue('spatial_learning_status', text).catch(this.error);
  }

  async startSpatialLearning() {
    this.log('Starting spatial learning');

    this.stopSpatialLearningTimers();
    this.setSpatialLearningState('learning', this.homey.__('spatial_learning.starting'));

    if (await this.sendSpatialLearningStart()) return;

    this.setSpatialLearningState('failed');
    throw new Error('The sensor did not confirm the start of spatial learning');
  }

  /**
   * Sends the start command.
   * @returns {Promise<boolean>} Whether the device confirmed that it started
   */
  async sendSpatialLearningStart() {
    // Payload: sub command (uint8) and a timestamp in ms that identifies this run (uint64)
    const data = Buffer.alloc(9);
    data.writeUInt8(SPATIAL_LEARNING.START, 0);
    data.writeBigUInt64LE(BigInt(Date.now()), 1);

    let timeout;
    const confirmation = new Promise(resolve => {
      this._confirmSpatialLearning = () => resolve(true);
      timeout = this.homey.setTimeout(() => resolve(false), SPATIAL_LEARNING_CONFIRM_TIMEOUT);
    });

    try {
      // The device answers with its own spatialLearning command, see onSpatialLearning
      await this.zclNode.endpoints[1].clusters[SonoffSpecificCluster.NAME].spatialLearning(
        { data }, { waitForResponse: false },
      );
      return await confirmation;
    } finally {
      this.homey.clearTimeout(timeout);
      this._confirmSpatialLearning = null;
    }
  }

  onSpatialLearning({ data }) {
    if (data[0] === SPATIAL_LEARNING.STARTED) {
      if (this._confirmSpatialLearning) this._confirmSpatialLearning();
      this.onSpatialLearningStarted(data);
      return;
    }

    if (data[0] === SPATIAL_LEARNING.RESULT && data.length >= 11) {
      // Payload: sub command (uint8), timestamp (uint64), state (uint8), reason (uint8)
      const state = data[9];
      const reason = data[10];
      const success = state === 0 && reason === 0;
      this.log(`Spatial learning finished, success: ${success}, state: ${state}, reason: ${reason}`);

      this.stopSpatialLearningTimers();
      this.setSpatialLearningState(success ? 'success' : 'failed');
      return;
    }

    this.log('Unknown spatial learning message:', data);
  }

  onSpatialLearningStarted(data) {
    // Payload: sub command (uint8), timestamp (uint64), expected end time in ms (uint64)
    const duration = data.length >= 17
      ? Number(data.readBigUInt64LE(9) - data.readBigUInt64LE(1))
      : 0;
    this.log(`Spatial learning started, expected duration: ${duration} ms`);

    this.stopSpatialLearningTimers();
    this.showSpatialLearningProgress(duration);

    // Do not keep waiting when the result gets lost, allow some extra time for it to arrive
    const timeout = Math.min(
      Math.max(duration + 15 * 1000, SPATIAL_LEARNING_MIN_TIMEOUT),
      SPATIAL_LEARNING_MAX_TIMEOUT,
    );
    this._spatialLearningTimeout = this.homey.setTimeout(() => {
      this.error('No spatial learning result received');
      this.stopSpatialLearningTimers();
      this.setSpatialLearningState('failed');
    }, timeout);
  }

  /**
   * Counts the status text up towards the moment the sensor expects to be done, since the sensor
   * only reports a start and a result and nothing in between.
   * @param {number} duration The expected duration in ms, 0 when the sensor did not report one
   */
  showSpatialLearningProgress(duration) {
    if (duration <= 0) {
      this.setSpatialLearningState('learning');
      return;
    }

    const startedAt = Date.now();
    const update = () => {
      // The run is only done once the result arrives, so the last percent is kept in reserve
      const progress = Math.min(99, Math.floor(((Date.now() - startedAt) / duration) * 100));
      const learning = this.homey.__(SPATIAL_LEARNING_TEXT.learning);
      this.setSpatialLearningState('learning', `${learning} ${progress}%`);
    };

    update();
    this._spatialLearningProgress = this.homey
      .setInterval(update, SPATIAL_LEARNING_PROGRESS_INTERVAL);
  }

  stopSpatialLearningTimers() {
    this.homey.clearTimeout(this._spatialLearningTimeout);
    this.homey.clearInterval(this._spatialLearningProgress);
  }

  onDeleted() {
    this.stopSpatialLearningTimers();
    super.onDeleted();
  }

}

module.exports = SensorSNZB06P24;
