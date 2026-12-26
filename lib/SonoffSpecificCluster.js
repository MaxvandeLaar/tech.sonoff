'use strict';

const { Cluster, ZCLDataTypes } = require('zigbee-clusters');

class SonoffSpecificCluster extends Cluster {

    static get ID() {
        return 64529;
    }
    
    static get NAME() {
        return 'SonoffSpecificCluster';
    }
    
    static get ATTRIBUTES() {
        return {
            child_lock: {
                id: 0x0000,
                type: ZCLDataTypes.bool
            },
            tamper: {
                id: 0x2000,
                type: ZCLDataTypes.uint8
            },
            illumination: {
                id: 0x2001,
                type: ZCLDataTypes.uint8
            },
            // Each bit enables a 0.5 m wide detection band, starting at the sensor
            occupancy_zone_enable: {
                id: 0x2016,
                type: ZCLDataTypes.map16(
                    'band0', 'band1', 'band2', 'band3',
                    'band4', 'band5', 'band6', 'band7'
                )
            },
            illumination_offset: {
                id: 0x2018,
                type: ZCLDataTypes.int16
            },
            radar_sensitivity: {
                id: 0x2021,
                type: ZCLDataTypes.int8
            },
            open_window: {
                id: 0x6000,
                type: ZCLDataTypes.bool
            },
            frost_protection_temperature: {
                id: 0x6002,
                type: ZCLDataTypes.int16
            },
            idle_steps: {
                id: 0x6003,
                type: ZCLDataTypes.uint16
            },
            closing_steps: {
                id: 0x6004,
                type: ZCLDataTypes.uint16
            },
            valve_opening_limit_voltage: {
                id: 0x6005,
                type: ZCLDataTypes.uint16
            },
            valve_closing_limit_voltage: {
                id: 0x6006,
                type: ZCLDataTypes.uint16
            },
            valve_motor_running_voltage: {
                id: 0x6007,
                type: ZCLDataTypes.uint16
            },
            valve_opening_degree: {
                id: 0x600b,
                type: ZCLDataTypes.uint8
            },
            valve_closing_degree: {
                id: 0x600c,
                type: ZCLDataTypes.uint8
            },
        };
    }

    static get COMMANDS() {
        return {
            // Used in both directions, the first data byte is the sub command
            spatialLearning: {
                id: 0x04,
                args: {
                    data: ZCLDataTypes.buffer
                }
            },
            // Only received: some firmware answers with the eWeLink manufacturer code
            spatialLearningManufacturer: {
                id: 0x04,
                manufacturerId: 0x1286,
                args: {
                    data: ZCLDataTypes.buffer
                }
            },
        };
    }
}

module.exports = SonoffSpecificCluster;